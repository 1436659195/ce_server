import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'

const load = () => import('../src/cli/relay-registration').catch(() => null)

test('registration deadline expires even while WebSocket remains CONNECTING', async () => {
  const mod = await load()
  expect(mod).not.toBeNull()
  if (!mod) return
  const socket = new EventEmitter()
  let expired = false
  mod.watchRelayRegistration(socket, () => { expired = true }, 10)
  await Bun.sleep(40)
  expect(expired).toBe(true)
})

test('registration deadline also covers OPEN sockets that never register', async () => {
  const mod = await load()
  expect(mod).not.toBeNull()
  if (!mod) return
  const socket = new EventEmitter()
  let expired = false
  mod.watchRelayRegistration(socket, () => { expired = true }, 10)
  socket.emit('open')
  socket.emit('pong')
  await Bun.sleep(40)
  expect(expired).toBe(true)
})

test('registration or close cancels deadline and removes the listener', async () => {
  const mod = await load()
  expect(mod).not.toBeNull()
  if (!mod) return
  for (const event of ['registered', 'close']) {
    const socket = new EventEmitter()
    let expired = false
    const done = mod.watchRelayRegistration(socket, () => { expired = true }, 10)
    if (event === 'registered') done()
    else socket.emit('close')
    await Bun.sleep(40)
    expect(expired).toBe(false)
    expect(socket.listenerCount('close')).toBe(0)
  }
})
