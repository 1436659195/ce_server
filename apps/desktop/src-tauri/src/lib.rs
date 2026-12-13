use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WindowEvent,
};
use tauri_plugin_shell::process::CommandEvent;
use tauri_plugin_shell::ShellExt;

#[derive(Debug, Deserialize, Serialize)]
struct DaemonInfo {
    port: Option<u16>,
    pid: Option<u32>,
    starting: Option<bool>,
    /// CE 在 starting 态写入的启动时刻（毫秒时间戳），用于识别残留的启动记录
    #[serde(rename = "startAt")]
    start_at: Option<u64>,
    version: Option<String>,
}

/// starting 态超过这个时长视为上次启动残留（正常就绪远快于该值；首次初始化走的是
/// 进程存活 + daemon.json 重写为 ready 的路径，不会卡在 starting）。
const STARTING_STALE_MS: u128 = 90_000;

/// 拉起后台服务后等待就绪的总时长。CE 首次初始化可能较慢，超时后仍可手动重试。
const READY_WAIT: Duration = Duration::from_secs(90);

/// 最近一次后台服务启动状态：`ce_service_status` 命令拉取 + `mori://service-status` 事件推送。
static SERVICE_STATUS: Mutex<Option<Value>> = Mutex::new(None);

/// 拉起+等待就绪流程进行中置位，防止连点“重试”重复拉起多个 daemon。
static LAUNCH_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

fn set_service_status(app: &AppHandle, payload: Value) {
    if let Ok(mut slot) = SERVICE_STATUS.lock() {
        *slot = Some(payload.clone());
    }
    let _ = app.emit("mori://service-status", payload);
}

/// 随包 CE 固定读写 ~/.ce（不读 CE_HOME），这里必须与它的实际写入位置一致，否则
/// 自定义 CE_HOME 时 Rust 与 CE 各读各的目录（启动/状态都会错位）。
fn ce_daemon_json_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".ce").join("daemon.json"))
}

fn read_daemon_port() -> Result<u16, String> {
    let path = ce_daemon_json_path().ok_or_else(|| "无法定位 ~/.ce/daemon.json".to_string())?;
    let raw = fs::read_to_string(&path).map_err(|_| "本机 ce 服务未运行".to_string())?;
    let info: DaemonInfo = serde_json::from_str(&raw).map_err(|e| format!("daemon.json 解析失败: {e}"))?;
    if info.starting.unwrap_or(false) {
        return Err("本机 ce 服务正在启动".to_string());
    }
    info.port.ok_or_else(|| "本机 ce 服务端口未就绪".to_string())
}

/// 探测阶段：ready=HTTP 已打通；starting=有进程正在注册启动；down=未启动/记录失效/无响应。
#[derive(Debug, Clone, Copy, PartialEq)]
enum CeProbePhase {
    Ready,
    Starting,
    Down,
}

/// daemon.json 里 starting 态的起始时刻：优先 `startAt`，读不到回退文件 mtime。
fn daemon_starting_since(raw_meta: &fs::Metadata, info: &DaemonInfo) -> Option<u128> {
    if let Some(at) = info.start_at {
        return Some(at as u128);
    }
    raw_meta
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis())
}

/// 实际探测本机后台服务是否可用：daemon.json 有记录 ≠ 服务可用，
/// 必须 HTTP 真正打通才算 ready（旧进程残留、进程已死但文件还在，都在这里暴露）。
fn ce_probe() -> (CeProbePhase, Option<Value>, Option<String>) {
    let Some(path) = ce_daemon_json_path() else {
        return (CeProbePhase::Down, None, Some("无法定位 ~/.ce 目录".into()));
    };
    let Ok(raw) = fs::read_to_string(&path) else {
        return (CeProbePhase::Down, None, None); // 无 daemon.json = 服务未启动，属正常态
    };
    let Ok(info) = serde_json::from_str::<DaemonInfo>(&raw) else {
        return (CeProbePhase::Down, None, Some("daemon.json 内容异常".into()));
    };
    if info.starting.unwrap_or(false) {
        let stale = fs::metadata(&path)
            .ok()
            .and_then(|meta| daemon_starting_since(&meta, &info))
            .map(|at| {
                let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
                now.saturating_sub(at) > STARTING_STALE_MS
            })
            .unwrap_or(false);
        return if stale {
            (CeProbePhase::Down, None, Some("上次启动中断，残留的启动记录已过期".into()))
        } else {
            (CeProbePhase::Starting, None, None)
        };
    }
    let Some(port) = info.port else {
        return (CeProbePhase::Starting, None, None);
    };
    match ureq::get(&format!("http://127.0.0.1:{port}/control/state"))
        .timeout(Duration::from_millis(1500))
        .call()
    {
        Ok(resp) => match resp.into_json::<Value>() {
            Ok(state) => (CeProbePhase::Ready, Some(state), None),
            Err(e) => (CeProbePhase::Down, None, Some(format!("服务响应异常: {e}"))),
        },
        Err(e) => (CeProbePhase::Down, None, Some(format!("端口 {port} 无响应: {e}"))),
    }
}

fn ce_http_get(route: &str) -> Result<Value, String> {
    let port = read_daemon_port()?;
    let url = format!("http://127.0.0.1:{port}/control{route}");
    let resp = ureq::get(&url)
        .timeout(Duration::from_secs(4))
        .call()
        .map_err(|e| format!("连接本机 ce 失败: {e}"))?;
    resp.into_json::<Value>().map_err(|e| format!("响应解析失败: {e}"))
}

fn ce_http_post(route: &str, body: Option<Value>) -> Result<Value, String> {
    let port = read_daemon_port()?;
    let url = format!("http://127.0.0.1:{port}/control{route}");
    let req = ureq::post(&url).timeout(Duration::from_secs(6));
    let resp = match body {
        Some(payload) => req.send_json(payload),
        None => req.call(),
    }
    .map_err(|e| format!("调用本机 ce 失败: {e}"))?;
    resp.into_json::<Value>().map_err(|e| format!("响应解析失败: {e}"))
}

#[tauri::command]
fn ce_get_state() -> Result<Value, String> {
    match ce_http_get("/state") {
        Ok(val) => Ok(val),
        Err(err) => Ok(json!({ "running": false, "error": err })),
    }
}

/// 解析 relay 地址：非空 MORI_RELAY_URL → ~/.ce/config.json 的 relay → 源码缺省（缺省地址不改）。
fn ce_relay_url() -> String {
    std::env::var("MORI_RELAY_URL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            ce_daemon_json_path()
                .and_then(|p| p.parent().map(|d| d.join("config.json")))
                .and_then(|cfg| fs::read_to_string(cfg).ok())
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
                .and_then(|v| v.get("relay").and_then(|r| r.as_str()).map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "ws://101.132.161.59:8606".to_string())
}

fn ce_sidecar_args() -> Vec<String> {
    let mut args = vec!["--daemon".to_string()];
    // relay 显式经 --relay 下发（CE 本体参数优先于其配置文件），保证服务用到的地址
    // 与客户端解析出的完全一致，避免两边读配置不同步。
    args.push(format!("--relay={}", ce_relay_url()));
    args
}

#[tauri::command]
fn ce_start(app: AppHandle) -> Result<Value, String> {
    if ce_probe().0 == CeProbePhase::Ready {
        return Ok(json!({ "ok": true, "alreadyRunning": true }));
    }
    // Starting（进程已在启动）与 Down（未启动/记录失效）都交给后台跟踪：按需拉起、
    // 等待真正就绪、把失败/超时状态推给界面；这里不再以“spawn 成功”冒充“服务就绪”。
    ce_launch_tracked(app);
    Ok(json!({ "ok": true, "starting": true }))
}

/// 最近一次后台服务启动状态（前端启动早期事件未接到时从这里补拉）。
#[tauri::command]
fn ce_service_status() -> Value {
    SERVICE_STATUS
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
        .unwrap_or_else(|| json!({ "phase": "unknown" }))
}

/// 拉起随包 ce 后台服务并跟踪到“真正就绪/失败/超时”，全程把状态推给界面。
/// 自动启动（应用打开时）与手动重试（ce_start）共用这一条路径。
fn ce_launch_tracked(app: AppHandle) {
    if LAUNCH_IN_FLIGHT.swap(true, Ordering::SeqCst) {
        return; // 已有一轮拉起在等待就绪，避免重复 spawn 多个 daemon
    }
    std::thread::spawn(move || {
        let report = |payload: Value| set_service_status(&app, payload);
        let finish = |payload: Value| {
            report(payload);
            LAUNCH_IN_FLIGHT.store(false, Ordering::SeqCst);
        };

        // 1) 先探测：服务已可用就不重复拉起
        let (phase, state, _detail) = ce_probe();
        if phase == CeProbePhase::Ready {
            let ws = state.as_ref().and_then(|s| s.get("wsConnected")).and_then(|v| v.as_bool());
            finish(json!({ "phase": "ready", "wsConnected": ws }));
            return;
        }

        let (spawned_tx, spawned_rx) = mpsc::channel::<Result<(), String>>();
        let (terminated_tx, terminated_rx) = mpsc::channel::<String>();

        if phase == CeProbePhase::Starting {
            // 已有进程正在启动（可能是用户/上次操作触发）：只等就绪，不重复拉起多个 daemon
            report(json!({ "phase": "starting" }));
            drop(terminated_tx); // 无 spawn，无退出事件可等
        } else {
            // 2) 需要拉起：spawn 失败在这里立刻可见，不再静默吞掉
            let sidecar = match app.shell().sidecar("ce") {
                Ok(cmd) => cmd.args(ce_sidecar_args()),
                Err(e) => {
                    finish(json!({
                        "phase": "start-failed",
                        "reason": "missing",
                        "detail": format!("未找到内嵌 ce 服务程序: {e}"),
                    }));
                    return;
                }
            };

            // spawn 与退出事件监听在 async 运行时里完成，经 std channel 交给等待线程
            std::thread::spawn(move || {
                tauri::async_runtime::block_on(async move {
                    // spawn() 是同步方法；Receiver::recv() 才是 async
                    match sidecar.spawn() {
                        Ok((mut rx, _child)) => {
                            let _ = spawned_tx.send(Ok(()));
                            // 服务进程刻意长驻：这里只监听“启动等待期内是否提前退出”，不主动 kill。
                            // 就绪与否由等待线程的探测循环判定；事件持续消费到进程退出为止。
                            while let Some(event) = rx.recv().await {
                                if let CommandEvent::Terminated(payload) = event {
                                    let why = match (payload.code, payload.signal) {
                                        (Some(code), _) => format!("进程已退出（退出码 {code}）"),
                                        (_, Some(sig)) => format!("进程被信号终止（{sig}）"),
                                        _ => "进程已退出".to_string(),
                                    };
                                    let _ = terminated_tx.send(why);
                                    break;
                                }
                            }
                        }
                        Err(e) => {
                            let _ = spawned_tx.send(Err(format!("{e}")));
                        }
                    }
                });
            });

            match spawned_rx.recv_timeout(Duration::from_secs(10)) {
                Ok(Ok(())) => {}
                Ok(Err(e)) => {
                    finish(json!({
                        "phase": "start-failed",
                        "reason": "spawn",
                        "detail": format!("启动本机 ce 失败: {e}"),
                    }));
                    return;
                }
                Err(_) => {
                    finish(json!({
                        "phase": "start-failed",
                        "reason": "spawn-timeout",
                        "detail": "启动本机 ce 超时：进程迟迟未能创建".to_string(),
                    }));
                    return;
                }
            }

            report(json!({ "phase": "starting" }));
        }

        // 3) 轮询等待真正就绪；进程提前退出/等待超时都会给出明确区分的状态
        let deadline = Instant::now() + READY_WAIT;
        let mut last_detail: Option<String> = None;
        let mut ever_starting = false;
        loop {
            if let Ok(why) = terminated_rx.try_recv() {
                // 进程在就绪前退出：以探测为准——若服务此刻已可用（如旧实例仍在）不算失败
                let (phase, state, _) = ce_probe();
                if phase != CeProbePhase::Ready {
                    finish(json!({
                        "phase": "start-failed",
                        "reason": "exited",
                        "detail": why,
                    }));
                    return;
                }
                let ws = state.as_ref().and_then(|s| s.get("wsConnected")).and_then(|v| v.as_bool());
                finish(json!({ "phase": "ready", "wsConnected": ws }));
                return;
            }
            let (phase, state, detail) = ce_probe();
            if phase == CeProbePhase::Ready {
                let ws = state.as_ref().and_then(|s| s.get("wsConnected")).and_then(|v| v.as_bool());
                finish(json!({ "phase": "ready", "wsConnected": ws }));
                return;
            }
            if phase == CeProbePhase::Starting {
                ever_starting = true;
            }
            if let Some(d) = detail {
                last_detail = Some(d);
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(700));
        }

        if ever_starting {
            finish(json!({
                "phase": "timeout",
                "reason": "starting",
                "detail": "后台服务长时间处于启动中仍未就绪".to_string(),
            }));
        } else {
            finish(json!({
                "phase": "timeout",
                "reason": "not-ready",
                "detail": last_detail.unwrap_or_else(|| "服务进程未能进入就绪状态".to_string()),
            }));
        }
    });
}

#[tauri::command]
fn ce_restart() -> Result<Value, String> {
    ce_http_post("/restart", None)
}

#[tauri::command]
fn ce_stop() -> Result<Value, String> {
    ce_http_post("/stop", None)
}

#[tauri::command]
fn ce_update_pin(pin: String) -> Result<Value, String> {
    ce_http_post("/pin", Some(json!({ "pin": pin })))
}

#[tauri::command]
fn ce_unpair_device(phone_id: String) -> Result<Value, String> {
    ce_http_post("/unpair", Some(json!({ "phoneId": phone_id })))
}

#[tauri::command]
fn ce_read_logs(lines: Option<u32>) -> Result<Value, String> {
    let n = lines.unwrap_or(80);
    ce_http_get(&format!("/logs?n={n}"))
}

#[tauri::command]
fn ce_doctor() -> Result<Value, String> {
    ce_http_get("/doctor")
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .setup(|app| {
            let show_i = MenuItem::with_id(app, "show", "打开 Mori", true, None::<&str>)?;
            let lock_i = MenuItem::with_id(app, "lock", "锁定客户端", true, None::<&str>)?;
            let restart_i = MenuItem::with_id(app, "restart", "重启本机服务（终端不断）", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_i = MenuItem::with_id(app, "quit", "退出并停止服务", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &lock_i, &restart_i, &sep, &quit_i])?;

            let mut tray = TrayIconBuilder::new()
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("Mori")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "lock" => {
                        show_main_window(app);
                        let _ = app.emit("mori://lock", ());
                    }
                    "restart" => {
                        let _ = ce_http_post("/restart", None);
                        let _ = app.emit("mori://service-restarted", ());
                    }
                    "quit" => {
                        let _ = ce_http_post("/stop", None);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            let _ = tray.build(app)?;

            // 随包 ce 后台服务：先实际探测（daemon.json 有记录 ≠ 可用），需要时拉起并等待真正就绪。
            // 失败/提前退出/超时/中继不可达都会经 mori://service-status 推给界面，不再静默吞掉。
            let handle = app.handle().clone();
            ce_launch_tracked(handle);

            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing window hides to system tray so local ce & terminals keep running
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            ce_get_state,
            ce_start,
            ce_service_status,
            ce_restart,
            ce_stop,
            ce_update_pin,
            ce_unpair_device,
            ce_read_logs,
            ce_doctor,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mori desktop");
}
