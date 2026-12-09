import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseMessagingArgs, runMessageCli } from '../src/cli/msg-cli'
import { MessengerEngine } from '../src/cli/messaging/engine'
import { MessagingLocalApi } from '../src/cli/messaging/local-api'
import { generateKeyPair } from '../src/shared/crypto'
test('message CLI preserves repeated files and explicit read coverage without model parameters', () => {
  expect(parseMessagingArgs(['send','room','--account','a','--text','正文','--file','/one','--file=/two','--op-key','retry'])).toMatchObject({operation:'send',body:{accountId:'a',roomId:'room',text:'正文',files:['/one','/two'],opKey:'retry'}})
  expect(parseMessagingArgs(['ack','room','--account','a','--coverage','exact-token']).body).toMatchObject({coverageToken:'exact-token',roomId:'room'})
  expect(parseMessagingArgs(['inbox','--account','a','--unread','--json']).body).toMatchObject({unread:true,accountId:'a'})
})

test('owner closes a communication account through the message CLI without deleting history', async () => {
  const f = localDaemon()
  expect(await f.run(['account', 'close', '--account', 'assistant'])).toEqual({ ok: true, data: { accountId: 'assistant', closed: true } })
  expect(f.engine.store.account('assistant')?.disabled).toBe(true)
  expect(f.engine.store.message('message')?.text).toBe('真实历史')
  expect(f.engine.store.account('other')?.disabled).not.toBe(true)
})

const cleanup: Array<() => void> = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close() })
function localDaemon() {
  const directory = mkdtempSync(join(tmpdir(), 'messenger-cli-')), keys = generateKeyPair()
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  const engine = new MessengerEngine({ cid: 'host', privateKey: keys.privateKey, publicKey: keys.publicKey, directory, sendEnvelope() {} })
  cleanup.push(() => engine.close())
  engine.createAccount({ id: 'assistant', name: '助理', ownerId: 'owner' })
  engine.createAccount({ id: 'other', name: '其他账号', ownerId: 'owner' })
  engine.store.putMessage({ ref: 'message', roomId: 'room', timestamp: 1, authorAccountId: 'owner', text: '真实历史' }, { accountIds: ['assistant'] })
  const api = new MessagingLocalApi(engine, { tokenPath: join(directory, 'api.token') })
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => api.handle(request) })
  cleanup.push(() => { server.stop(true) })
  writeFileSync(join(directory, 'daemon.json'), JSON.stringify({ pid: process.pid, port: server.port }))
  const output: string[] = []
  const run = async (args: string[]) => {
    // Fail before invoking legacy CLI code: never contact the user's real daemon.
    expect(parseMessagingArgs(['--ce-dir', directory, ...args])).toHaveProperty('ceDirectory', directory)
    await runMessageCli(['--ce-dir', directory, '--token-file', join(directory, 'api.token'), ...args], { write: text => output.push(text) })
    return JSON.parse(output.at(-1)!) as any
  }
  const call = (operation: string, body: Record<string, unknown>, token: string) => api.handle(new Request(`http://localhost/msg/v1/${operation}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  return { directory, engine, run, call, output, admin: readFileSync(join(directory, 'api.token'), 'utf8').trim() }
}

test('owner grant parser binds an executor, account, actions, rooms and expiry', () => {
  expect(parseMessagingArgs(['credential', 'grant', '--account', 'assistant', '--executor', 'assistant', '--action', 'read', '--action', 'send', '--room', 'room', '--expires-at', '4102444800000', '--out', '/tmp/executor.token'])).toMatchObject({
    operation: 'credential', outputFile: '/tmp/executor.token', body: { accountIds: ['assistant'], executorId: 'assistant', actions: ['read', 'send'], roomIds: ['room'], expiresAt: 4102444800000 },
  })
  expect(() => parseMessagingArgs(['install', '--account', 'assistant', '--dir', '/tmp/project', '--action', 'credential'])).toThrow(/action/)
  expect(() => parseMessagingArgs(['credential', 'grant', '--account', 'assistant', '--out', '/tmp/token', '--expires-at', 'tomorrow'])).toThrow(/expires-at/)
})

test('owner grant writes a private scoped token without printing credentials', async () => {
  const f = localDaemon(), tokenFile = join(f.directory, 'executor.token')
  const result = await f.run(['credential', 'grant', '--account', 'assistant', '--room', 'room', '--action', 'read', '--out', tokenFile])
  const token = readFileSync(tokenFile, 'utf8').trim()
  expect(result).toMatchObject({ ok: true, data: { tokenFile, grant: { accountIds: ['assistant'], executorId: 'assistant', actions: ['read'], roomIds: ['room'] } } })
  expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
  expect(f.output.join('\n')).not.toContain(token)
  expect(f.output.join('\n')).not.toContain(f.admin)
  const context = f.engine.authority.resolve(token, 'assistant', 'read', 'room')
  expect(f.engine.authority.scope(context)).toMatchObject({ executorId: 'assistant', roomIds: ['room'] })
  expect(() => f.engine.authority.resolve(token, 'other', 'read', 'room')).toThrow('not_authorized')
  expect(() => f.engine.authority.resolve(token, 'assistant', 'read', 'private')).toThrow('not_authorized')
  expect((await f.call('credential', { accountIds: ['other'], actions: ['read'] }, token)).status).toBe(403)
  const revoked = await f.run(['credential', 'revoke', '--credential-file', tokenFile])
  expect(revoked).toMatchObject({ ok: true, data: { revoked: true, tokenFile } })
  expect(f.engine.authority.hasCredential(token)).toBe(false)
})

test('install creates same-source handbooks with an explicit scoped credential and rotates it', async () => {
  const f = localDaemon(), project = join(f.directory, 'project')
  const installed = await f.run(['install', '--account', 'assistant', '--dir', project, '--room', 'room'])
  expect(installed.ok).toBe(true)
  const { tokenFile, configPath, skillPaths } = installed.data
  const token = readFileSync(tokenFile, 'utf8').trim(), config = JSON.parse(readFileSync(configPath, 'utf8'))
  expect(config).toMatchObject({ accountId: 'assistant', executorId: 'assistant', tokenFile, grant: { roomIds: ['room'] } })
  expect(config).not.toHaveProperty('token')
  expect(config.grant.actions).not.toContain('manage')
  expect(config.grant.actions).not.toContain('files')
  expect(skillPaths).toHaveLength(2)
  const manuals = skillPaths.map((path: string) => readFileSync(path, 'utf8'))
  expect(manuals[0]).toBe(manuals[1])
  expect(manuals[0]).toContain('--token-file')
  expect(manuals[0]).toContain('coverage')
  expect(manuals[0]).not.toContain(f.admin)
  expect(manuals[0]).not.toContain(token)
  expect(manuals[0]).not.toContain('credential grant')
  expect(manuals[0]).not.toContain('api.token')
  expect(statSync(tokenFile).mode & 0o777).toBe(0o600)
  const ready = await f.run(['ready', '--account', 'assistant', '--token-file', tokenFile])
  expect(ready).toMatchObject({ ok: true, data: { ready: true, accountId: 'assistant' } })
  await f.run(['install', '--account', 'assistant', '--dir', project, '--room', 'room'])
  expect(f.engine.authority.hasCredential(token)).toBe(false)
  expect(readFileSync(tokenFile, 'utf8').trim()).not.toBe(token)
})

test('missing explicit credentials never fall back to the owner administrator token', async () => {
  const f = localDaemon()
  await expect(f.run(['ready', '--account', 'assistant', '--token-file', join(f.directory, 'missing.token')])).rejects.toThrow(/ENOENT/)
  expect(f.output).toEqual([])
  await expect(f.run(['credential', 'grant', '--account', 'assistant', '--out', join(f.directory, 'api.token')])).rejects.toThrow(/exists|存在/)
  expect(readFileSync(join(f.directory, 'api.token'), 'utf8').trim()).toBe(f.admin)
})

test('executor labels cannot escape the package credential directory', async () => {
  const f = localDaemon(), project = join(f.directory, 'project')
  const installed = await f.run(['install', '--account', 'assistant', '--executor', '..', '--dir', project])
  expect(installed.data.tokenFile).toStartWith(join(project, '.ce', 'messaging') + '/')
  expect(JSON.parse(readFileSync(installed.data.configPath, 'utf8')).executorId).toBe('..')
})
