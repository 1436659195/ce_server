import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDigitalPersonRuntime } from '../src/cli/digital-person-runtime'
import { MessagingHost } from '../src/cli/messaging/host'
import { generateKeyPair } from '../src/shared/crypto'

test('communication-only production composition never opens a runtime database or configures models', async () => {
  const root = mkdtempSync(join(tmpdir(), 'communication-bootstrap-')), keys = generateKeyPair()
  const host = new MessagingHost({ directory: join(root, 'messaging'), cid: 'host', ...keys, sendEnvelope() {}, environment: {} })
  try {
    expect(await startDigitalPersonRuntime({ enabled: false, directory: root, configure: () => { throw new Error('must not configure runtime') } })).toBeUndefined()
    expect(existsSync(join(root, 'bot-runtime.sqlite'))).toBe(false)
    expect(await host.operation({ op: 'accountCreate', accountId: 'person', name: 'Person' }, 'owner')).toMatchObject({ ok: true, data: { id: 'person' } })
    expect(await host.operation({ op: 'inbox', accountId: 'person' }, 'owner')).toMatchObject({ ok: true })
  } finally { await host.close(); rmSync(root, { recursive: true, force: true }) }
})

test('runtime startup failure leaves independently owned communication running', async () => {
  const root = mkdtempSync(join(tmpdir(), 'communication-bootstrap-')), keys = generateKeyPair()
  const host = new MessagingHost({ directory: join(root, 'messaging'), cid: 'host', ...keys, sendEnvelope() {}, environment: {} })
  try {
    await expect(startDigitalPersonRuntime({ enabled: true, directory: root, configure: () => { throw new Error('isolated model failure') } })).rejects.toThrow('isolated model failure')
    expect(await host.operation({ op: 'accountCreate', accountId: 'person', name: 'Person' }, 'owner')).toMatchObject({ ok: true })
    expect(await host.operation({ op: 'accounts' }, 'owner')).toMatchObject({ ok: true, data: [{ id: 'person' }] })
  } finally { await host.close(); rmSync(root, { recursive: true, force: true }) }
})
