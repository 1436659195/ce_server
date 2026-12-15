# Coding Everywhere —— Windows 一行命令安装器。
# 用户用法:  irm http://<中继>:8606/install.ps1 | iex
# 下方 $relay 变量由中继 serve 本脚本时按请求 Host 注入(如 ws://101.132.161.59:8606)。
$ErrorActionPreference = 'Stop'
$relay = '__RELAY_URL__'

function Ask-Yes($msg) {
  $a = Read-Host "$msg [y/N]"
  return $a -match '^[yY]'
}

$ceEngineFound = $false
foreach ($ceEngine in 'claude', 'codex') {
  if (Get-Command $ceEngine -CommandType Application,ExternalScript -ErrorAction SilentlyContinue) {
    Write-Host "[install] 已找到 $ceEngine 命令，登录状态与模型可用性将在创建数字人时验证。"
    $ceEngineFound = $true
  } else {
    Write-Host "[install] 未找到 $ceEngine 命令。"
  }
}
if (-not $ceEngineFound) {
  Write-Host "[install] 未检测到 Claude Code 和 Codex CLI，暂时可能无法使用 Mori 数字人。可在安装 CE 后再安装任一引擎，仍可接入第三方助手。"
  if (-not (Ask-Yes "[install] 继续安装 CE？")) { Write-Host "[install] 已取消"; return }
}

# ① ce.exe(已有且与中继 sha256 一致才跳过,否则下载/升级;hash 比 size 可靠:同 size 不同内容也检出)
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\ce'
New-Item -ItemType Directory -Force -Path $installDir | Out-Null
$exe = Join-Path $installDir 'ce.exe'
$dlBase = $relay -replace '^ws','http'
$dlUrl = "$dlBase/dl/ce-windows-x64.exe"
$shaUrl = "$dlBase/dl/sha256.txt"
if (Test-Path $exe) {
  $remoteHash = $null
  try {
    # 解析 sha256.txt 取 ce-windows-x64.exe 的 hash(sha256sum 格式 "<hash>  <name>")
    $shaList = (Invoke-WebRequest $shaUrl -UseBasicParsing).Content
    $line = ($shaList -split "`n" | Where-Object { $_ -match 'ce-windows-x64\.exe\s*$' } | Select-Object -First 1)
    if ($line) { $remoteHash = ($line -split '\s+')[0].ToLower() }
  } catch {}
  $localHash = (Get-FileHash $exe -Algorithm SHA256).Hash.ToLower()
  if ($remoteHash -and $remoteHash -eq $localHash) {
    Write-Host "[install] ce.exe 已是最新($localHash),跳过下载"
  } else {
    # Windows 不允许覆盖运行中的 exe:更新前先停旧 ce(下方 ⑥ 会重新拉起)。
    # ce 重启带 cid 注册回同一 sid,配对码/白名单不丢 —— 停是安全的。
    $oldRunning = Get-Process -Name 'ce' -ErrorAction SilentlyContinue
    if ($oldRunning) {
      Write-Host "[install] 旧 ce 在跑(PID $($oldRunning.Id -join ',')),先停止再覆盖更新" -ForegroundColor Yellow
      $oldRunning | Stop-Process -Force
      $oldRunning | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue
    }
    Write-Host "[install] ce.exe 有更新(本地 $localHash / 远程 $remoteHash),重新下载"
    Invoke-WebRequest -Uri $dlUrl -OutFile $exe
  }
} else {
  Write-Host "[install] 下载 $dlUrl"
  Invoke-WebRequest -Uri $dlUrl -OutFile $exe
}

# ② 选盘(= 工作根目录,前端文件栏的浏览根;默认有 D: 用 D:、否则 C:)+ 写 config.json(ce 启动读它,不必每次带 --relay)
$ceDir = Join-Path $env:USERPROFILE '.ce'
New-Item -ItemType Directory -Force -Path $ceDir | Out-Null
$cfgPath = Join-Path $ceDir 'config.json'
$oldRoot = $null
if (Test-Path $cfgPath) {
  try { $oldRoot = (Get-Content $cfgPath -Raw | ConvertFrom-Json).root } catch {}
}

# 枚举本地盘:固定 + 可移动(排除 CD-ROM/网络盘);IsReady 滤掉未就绪的空卡槽
$drives = @([System.IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and ($_.DriveType -eq 'Fixed' -or $_.DriveType -eq 'Removable') })
Write-Host "[install] 选择文件根盘(手机文件栏从它浏览):"
for ($i = 0; $i -lt $drives.Count; $i++) {
  $d = $drives[$i]
  $type = if ($d.DriveType -eq 'Fixed') { '固定盘' } else { '可移动' }
  $free = [math]::Round($d.TotalFreeSpace / 1GB, 1)
  Write-Host ("  [{0}] {1}  {2}  剩余 {3} GB" -f ($i + 1), $d.Name, $type, $free)
}
function Find-DriveIdx([object[]]$ds, [string]$path) {
  for ($i = 0; $i -lt $ds.Count; $i++) { if ($ds[$i].Name -ieq $path) { return $i } }
  return -1
}
# 默认:重跑时旧配置的根(回车保持)→ 首装 D:(有则)→ C: → 第 0 个
$defaultIdx = if ($oldRoot) { Find-DriveIdx $drives $oldRoot } else { Find-DriveIdx $drives 'D:\' }
if ($defaultIdx -lt 0) { $defaultIdx = Find-DriveIdx $drives 'C:\' }
if ($defaultIdx -lt 0) { $defaultIdx = 0 }
$sel = Read-Host ("[install] 输入编号(回车 = [{0}] {1})" -f ($defaultIdx + 1), $drives[$defaultIdx].Name)
$idx = $defaultIdx
if ($sel -match '^\s*\d+\s*$') {
  $n = [int]$sel - 1
  if ($n -ge 0 -and $n -lt $drives.Count) { $idx = $n }
  else { Write-Host "[install] 编号超出范围,用默认" -ForegroundColor Yellow }
}
$root = $drives[$idx].Name
$rootChanged = ($oldRoot -ine $root)  # null→值也算改:首次落盘/从坏值修复,同样要重启 ce 才生效
@{ relay = $relay; root = $root } | ConvertTo-Json | Set-Content $cfgPath
if ($rootChanged) {
  Write-Host "[install] 文件根: $oldRoot → $root(下方重启 ce 后生效)" -ForegroundColor Yellow
} else {
  Write-Host "[install] 文件根: $root"
}

# ④ 注册 ce 到用户 PATH(新终端里 ce 命令生效)
$userPath = [Environment]::GetEnvironmentVariable('Path','User')
if ($userPath -notlike "*$installDir*") {
  [Environment]::SetEnvironmentVariable('Path', "$userPath;$installDir", 'User')
  Write-Host "[install] 已加到用户 PATH(新终端里 ce 命令生效)"
}

# ⑤ 开机自启?(已设则跳过问,防呆;写 HKCU Run,免 UAC)
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$alreadyAuto = (Get-ItemProperty -Path $runKey -Name 'CodingEverywhere' -ErrorAction SilentlyContinue).CodingEverywhere
if ($alreadyAuto) {
  Write-Host "[install] 开机自启已设置,跳过"
} elseif (Ask-Yes("[install] 是否开机自动启动 ce?")) {
  New-Item -Path $runKey -Force | Out-Null
  Set-ItemProperty -Path $runKey -Name 'CodingEverywhere' -Value $exe
  Write-Host "[install] 已设置开机自启"
}

# ⑥ 启动 ce(已在跑 = 本次未更新,复用其连接码;② 更新路径停了旧进程,此处查无进程 → 落到下方拉起新版)
$running = Get-Process -Name 'ce' -ErrorAction SilentlyContinue
# ③ 换了盘 → 停旧 ce 重启才生效(同 ② 更新逻辑;ce 重启带 cid 注册回同一 sid,配对码/白名单不丢)
if ($running -and $rootChanged) {
  Write-Host "[install] 文件根已改($oldRoot → $root),重启 ce 使其生效" -ForegroundColor Yellow
  $running | Stop-Process -Force
  $running | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue
  $running = $null
}
if ($running) {
  Write-Host "[install] ce 已在运行(PID $($running.Id -join ',')),不重复启动" -ForegroundColor Yellow
  $codeFile = Join-Path $ceDir 'connection-code.json'
  if (Test-Path $codeFile) {
    Write-Host "[install] 原 ce 的连接码(手机粘码用):"
    Write-Host (Get-Content $codeFile -Raw)
    Write-Host "[install] 二维码请到原 ce 窗口查看(它还在跑)" -ForegroundColor Yellow
  } else {
    Write-Host "[install] 未找到连接码文件,请到原 ce 窗口扫码" -ForegroundColor Yellow
  }
  return
}
Write-Host "[install] 启动 ce..."
& $exe
