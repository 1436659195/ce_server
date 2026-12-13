import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import nacl from 'tweetnacl'
import { externalFixture, b64, seal } from './group-external-agent-v2.test'

async function waitFor(check: () => boolean, timeout = 4000) {
  const until = Date.now() + timeout
  while (!check()) { if (Date.now() > until) throw Error('condition timeout'); await Bun.sleep(20) }
}

test('downloaded Node client pairs, decrypts announcements and multiple epochs, sends mentions and resumes identity', async () => {
  const f = await externalFixture()
  try {
    const path = join(f.dir, 'guest.mjs'), store = join(f.dir, 'rooms')
    const response = await fetch(f.origin + '/guest/ce-guest.mjs')
    expect(response.ok).toBe(true); writeFileSync(path, await response.text())
    const run = async (...args: string[]) => {
      const p = Bun.spawn(['node', path, ...args], { env: { ...process.env, CE_GUEST_DIR: store }, stdout: 'pipe', stderr: 'pipe' })
      const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
      expect(code).toBe(0); return out + err
    }
    const code = await f.issue(), initial = b64(f.key())
    const pairArgs = ['pair', code, '--key', initial, '--relay', f.origin, '--name', '外部助手', '--room', 'room']
    await run(...pairArgs); await f.rotate()
    await f.post({ kind: 'text', text: '第一代可见' })
    await run('read', '--room', 'room')
    const application = (payload: any) => ({ kind: 'text', text: '', application: { namespace: 'ce.group.collaboration', version: 1, payload } })
    await f.post(application({ type: 'announcement', text: '外部助手负责测试', revision: 1 }))
    await f.post(application({ type: 'activity', text: 'noise' }))
    expect(await run('announcement', '--room', 'room')).toContain('外部助手负责测试')
    await f.rotate()
    await f.post({ kind: 'text', text: '第二代可见' })
    const read = await run('read', '--history', '50', '--room', 'room')
    expect(read).toContain('第一代可见'); expect(read).toContain('第二代可见'); expect(read).toContain('[群公告更新]'); expect(read).not.toContain('不支持的消息类型')
    const cfgPath = join(store, 'room.json'), cfg = () => JSON.parse(readFileSync(cfgPath, 'utf8'))
    expect(statSync(cfgPath).mode & 0o777).toBe(0o600)
    const before = cfg()
    await run(...pairArgs)
    expect(cfg().pubKey).toBe(before.pubKey); expect(cfg().memberId).toBe(before.memberId); expect(cfg().lastSeq).toBe(before.lastSeq)
    const registry = f.hub.groups!, originalCall = registry.callAsGuest.bind(registry)
    const postKeys: string[] = []
    registry.callAsGuest = async env => {
      if (env.op === 'group-post') {
        postKeys.push((env.payload as any).opKey)
        if (postKeys.length === 1) { await f.rotate(); return { reqId: env.reqId!, ok: false, error: { code: 'version_conflict', message: 'sync required' } } }
      }
      return originalCall(env)
    }
    expect(await run('send', '@主人 你好', '--room', 'room')).toContain('已发')
    expect(postKeys).toHaveLength(2); expect(postKeys[0]).toBe(postKeys[1])
    const last = (await f.snapshot()).msgs.at(-1)
    expect(last).toMatchObject({ protocol: 2, membershipEpoch: cfg().membershipEpoch, keyEpoch: cfg().keyEpoch, mentions: [(await f.snapshot()).members.find((m: any) => m.human).memberId] })
    const raw = Buffer.from(last.ct, 'base64')
    expect(raw.length).toBeGreaterThan(24)
  } finally { await f.close() }
})

test('listen queues a second wake while busy, ignores applications, exits when access is revoked', async () => {
  const f = await externalFixture()
  let proc: ReturnType<typeof Bun.spawn> | undefined
  try {
    const script = join(f.dir, 'guest.mjs'), store = join(f.dir, 'rooms'), marker = join(f.dir, 'runs')
    writeFileSync(script, await (await fetch(f.origin + '/guest/ce-guest.mjs')).text())
    const code = await f.issue()
    const pair = Bun.spawn(['node', script, 'pair', code, '--key', b64(f.key()), '--relay', f.origin, '--name', '外部助手', '--room', 'room'], { env: { ...process.env, CE_GUEST_DIR: store }, stdout: 'ignore', stderr: 'pipe' })
    expect(await pair.exited).toBe(0)
    const peerCode = await f.issue()
    const peer = await f.api('pair', { code: peerCode, name: '同伴', pubKey: b64(nacl.box.keyPair().publicKey) })
    await f.rotate()
    const runner = join(f.dir, 'runner.mjs')
    writeFileSync(runner, `import {appendFileSync} from 'node:fs'; process.stdin.resume(); process.stdin.on('end', async () => {appendFileSync(${JSON.stringify(marker)}, 'run\\n'); await new Promise(r=>setTimeout(r,400)); console.log('已处理')})`)
    proc = Bun.spawn(['node', script, 'listen', '--room', 'room', '--run', `node '${runner}'`], { env: { ...process.env, CE_GUEST_DIR: store }, stdout: 'ignore', stderr: 'ignore' })
    const runs = () => { try { return readFileSync(marker, 'utf8').trim().split('\n').length } catch { return 0 } }
    await f.post({ kind: 'text', text: '@外部助手 第一条' })
    await waitFor(() => runs() === 1)
    await f.post({ kind: 'text', text: '@外部助手 第二条' })
    await waitFor(() => runs() === 2)
    await Bun.sleep(600)
    await f.post({ kind: 'text', text: '', application: { namespace: 'ce.group.collaboration', payload: { type: 'activity' } } })
    await Bun.sleep(100); expect(runs()).toBe(2)
    await f.post({ kind: 'text', text: '@同伴 请处理' }, [peer.memberId])
    const meta = (await f.snapshot()).meta
    expect(await f.api('post', { code: peerCode, memberId: peer.memberId, protocol: 2, membershipEpoch: meta.membershipEpoch, keyEpoch: meta.keyEpoch, ct: seal(f.key(), { kind: 'text', text: '同伴普通发言' }), readUpTo: 999 })).toMatchObject({ ok: true })
    await Bun.sleep(100); expect(runs()).toBe(2)
    await f.post({ kind: 'text', text: '@所有人 开始下一轮' })
    await waitFor(() => runs() === 3)
    const memberId = JSON.parse(readFileSync(join(store, 'room.json'), 'utf8')).memberId
    await f.rotate(memberId)
    expect(await Promise.race([proc.exited, Bun.sleep(2000).then(() => -1)])).toBe(1)
    expect(readdirSync(join(store, 'logs', 'room')).length).toBe(3)
  } finally { proc?.kill(); await f.close() }
}, 10000)

test('Node guest supports custody room post, ciphertext recovery and explicit read coverage', async () => {
  const f = await externalFixture()
  try {
    const script = join(f.dir, 'guest.mjs'), store = join(f.dir, 'rooms')
    writeFileSync(script, await (await fetch(f.origin + '/guest/ce-guest.mjs')).text())
    const run = async (...args: string[]) => {
      const proc = Bun.spawn(['node', script, ...args], { env: { ...process.env, CE_GUEST_DIR: store }, stdout: 'pipe', stderr: 'pipe' })
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      expect(code).toBe(0); return out + err
    }
    const code = await f.issue()
    await run('pair', code, '--key', b64(f.key()), '--relay', f.origin, '--name', '外部', '--room', 'room')
    await f.rotate()
    const registry: any = f.hub.groups!, group = registry.groups.get(f.groupId), envelopes = new Map<string, any>()
    registry.ctx.custody = {
      coordinated: false, refreshStatus: async () => {}, status: () => ({ used: 0, limit: 20, allOffline: false }), historySources: () => ['memory-fixture'],
      ensureDurable: async (e: any) => { envelopes.set(e.eventId, structuredClone(e)) }, ledger: { hasCustodyReceipt: () => true }, notifyCommitted() {},
      readPublished: async (_owner: string, _room: string, id: string) => envelopes.get(id),
    }
    group.meta.storageMode = 'custody-v1'
    expect(await run('send', '托管消息', '--room', 'room')).toContain('已发')
    expect(group.msgs.at(-1)).toMatchObject({ custodyStored: true, ct: '', messageClass: 'text' })
    expect(await run('read', '--room', 'room')).toContain('托管消息')
    const memberId = JSON.parse(readFileSync(join(store, 'room.json'), 'utf8')).memberId
    expect(group.members.get(memberId).explicitReadUpTo).toBe(1)
  } finally { await f.close() }
})
