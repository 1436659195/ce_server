use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WindowEvent,
};
use tauri_plugin_shell::ShellExt;

#[derive(Debug, Deserialize, Serialize)]
struct DaemonInfo {
    port: Option<u16>,
    pid: Option<u32>,
    starting: Option<bool>,
    version: Option<String>,
}

fn ce_daemon_json_path() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("CE_HOME") {
        if !custom.trim().is_empty() {
            return Some(PathBuf::from(custom).join("daemon.json"));
        }
    }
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

fn ce_sidecar_args() -> Vec<String> {
    let mut args = vec!["--daemon".to_string()];
    if let Ok(relay_env) = std::env::var("MORI_RELAY_URL") {
        if !relay_env.trim().is_empty() {
            args.push(format!("--relay={}", relay_env.trim()));
            return args;
        }
    }
    let has_config_relay = ce_daemon_json_path()
        .and_then(|p| p.parent().map(|d| d.join("config.json")))
        .and_then(|cfg| fs::read_to_string(cfg).ok())
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.get("relay").and_then(|r| r.as_str()).map(|s| !s.trim().is_empty()))
        .unwrap_or(false);
    if !has_config_relay {
        args.push("--relay=ws://101.132.161.59:8606".to_string());
    }
    args
}

#[tauri::command]
fn ce_start(app: AppHandle) -> Result<Value, String> {
    if read_daemon_port().is_ok() {
        return Ok(json!({ "ok": true, "alreadyRunning": true }));
    }
    let sidecar = app
        .shell()
        .sidecar("ce")
        .map_err(|e| format!("未找到内嵌 ce 服务: {e}"))?;
    sidecar
        .args(ce_sidecar_args())
        .spawn()
        .map_err(|e| format!("启动本机 ce 失败: {e}"))?;
    Ok(json!({ "ok": true, "started": true }))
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

            // Auto-start bundled ce daemon if not already running
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                if read_daemon_port().is_err() {
                    if let Ok(cmd) = handle.shell().sidecar("ce") {
                        let _ = cmd.args(ce_sidecar_args()).spawn();
                    }
                }
            });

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
