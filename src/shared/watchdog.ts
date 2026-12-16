export function startWatchdog(healthy: () => boolean) {
  const { NOTIFY_SOCKET, WATCHDOG_USEC, WATCHDOG_PID } = process.env
  const timeout = Number(WATCHDOG_USEC)
  if (process.platform !== 'linux' || !NOTIFY_SOCKET || !(timeout > 0) || WATCHDOG_PID && Number(WATCHDOG_PID) !== process.pid) return
  const { dlopen } = require('bun:ffi') as typeof import('bun:ffi')
  const systemd = dlopen('libsystemd.so.0', { sd_notify: { args: ['i32', 'cstring'], returns: 'i32' } })
  const message = Buffer.from('WATCHDOG=1\0')
  const beat = () => { if (healthy()) systemd.symbols.sd_notify(0, message) }
  beat()
  return setInterval(beat, Math.max(1, Math.floor(timeout / 3000))).unref()
}
