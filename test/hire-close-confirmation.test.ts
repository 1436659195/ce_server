import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatHub } from '../src/cli/chat'

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'ce-hire-close-'))
  const statePath = join(directory, 'chat.json')
  const hire = { groupId: 'hire', groupName: '分享', agent: '助手', botId: 'bot', quota: {}, used: { tokens: 0, runs: 0 }, accountedRuns: 0 }
  writeFileSync(statePath, JSON.stringify({ v: 1, keys: {}, agents: {}, hires: { hire } }))
  const open = () => new ChatHub({ cid: 'test', privKey: new Uint8Array(32), pubKey: new Uint8Array(32), statePath, sendEnvelope() {} })
  return { directory, statePath, open, chat: open() }
}

test('CE hire cleanup confirms only a durable ledger removal and stays idempotent after restart', async () => {
  const f = fixture()
  try {
    expect(f.chat.hireClose({ groupId: 'hire' }).ok).toBe(true)
    expect(JSON.parse(readFileSync(f.statePath, 'utf8')).hires.hire).toBeUndefined()
    await f.chat.close()
    const reopened = f.open()
    try {
      expect(reopened.hireStatus().data).toEqual([])
      expect(reopened.hireClose({ groupId: 'hire' }).ok).toBe(true)
    } finally { await reopened.close() }
  } finally { await f.chat.close(); rmSync(f.directory, { recursive: true, force: true }) }
})

test('failed CE ledger persistence returns failure and restores the exact retry target', async () => {
  const f = fixture()
  try {
    renameSync(f.statePath, `${f.statePath}.saved`)
    mkdirSync(f.statePath)
    const result = f.chat.hireClose({ groupId: 'hire' })
    expect(result.ok).toBe(false)
    expect((result as { error?: string }).error).toContain('保存')
    expect((f.chat.hireStatus().data as any[]).map(record => record.groupId)).toEqual(['hire'])
    rmSync(f.statePath, { recursive: true })
    renameSync(`${f.statePath}.saved`, f.statePath)
    expect(f.chat.hireClose({ groupId: 'hire' }).ok).toBe(true)
    expect(JSON.parse(readFileSync(f.statePath, 'utf8')).hires.hire).toBeUndefined()
  } finally { await f.chat.close(); rmSync(f.directory, { recursive: true, force: true }) }
})
