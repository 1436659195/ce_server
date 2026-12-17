import type { WebSocket } from 'ws'

export class DeviceLinks {
  private waiting = new Map<string, WebSocket>()
  private active = new Set<WebSocket>()

  accept(ws: WebSocket, path: string) {
    const match = /^\/link\/(wait|join)\/([a-f0-9]{64})$/.exec(path)
    if (!match) return ws.close(1008, 'invalid link')
    const [, mode, id] = match
    const peer = this.waiting.get(id)
    if (mode === 'wait') {
      if (peer || this.waiting.size >= 1024) return ws.close(1013, 'link busy')
      this.waiting.set(id, ws)
      const expiry = setTimeout(() => ws.close(1008, 'expired'), 300000)
      ws.once('close', () => {
        clearTimeout(expiry)
        if (this.waiting.get(id) === ws) this.waiting.delete(id)
      })
      ws.once('paired', () => clearTimeout(expiry))
      ws.send('ready')
      return
    }
    if (!peer || peer.readyState !== 1) return ws.close(1008, 'no link')
    if (this.active.size >= 512) return ws.close(1013, 'link busy')
    this.active.add(ws)
    ws.once('close', () => this.active.delete(ws))
    this.waiting.delete(id)
    peer.emit('paired')
    const timer = setTimeout(() => ws.close(1008, 'expired'), 900000)
    let bytes = 0
    for (const [from, to] of [[ws, peer], [peer, ws]]) {
      from.once('close', () => { clearTimeout(timer); to.close() })
      from.on('message', (data, binary) => {
        const size = Buffer.byteLength(data as Buffer)
        if (!binary || size > 300000 || (bytes += size) > 512 * 1024 * 1024 || to.bufferedAmount > 4194304) return from.close(1009, 'link limit')
        if (to.readyState === 1) to.send(data, { binary: true })
      })
    }
    ws.send('paired')
    peer.send('paired')
  }
}
