interface Socket {
  on(event: 'close', listener: () => void): unknown
  off(event: 'close', listener: () => void): unknown
}

export function watchRelayRegistration(socket: Socket, onTimeout: () => void, timeoutMs = 15_000): () => void {
  const done = () => { clearTimeout(timer); socket.off('close', done) }
  const timer = setTimeout(() => { done(); onTimeout() }, timeoutMs)
  socket.on('close', done)
  return done
}
