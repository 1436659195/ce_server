import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const failure of ['missing-command', 'not-executable', 'missing-directory'] as const) {
  test(`legacy twin ${failure} reports a warning without an uncaught process error`, () => {
    const directory = mkdtempSync(join(tmpdir(), 'ce-twin-spawn-error-'))
    try {
      const bin = join(directory, 'bin'); mkdirSync(bin)
      if (failure !== 'missing-command') writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: failure === 'not-executable' ? 0o644 : 0o755 })
      const cwd = failure === 'missing-directory' ? join(directory, 'missing') : directory
      const script = `
        import { ChatHub } from ${JSON.stringify(new URL('../src/cli/chat.ts', import.meta.url).pathname)};
        import { generateKeyPair } from ${JSON.stringify(new URL('../src/shared/crypto.ts', import.meta.url).pathname)};
        const directory = ${JSON.stringify(directory)}, cwd = ${JSON.stringify(cwd)};
        const keys = generateKeyPair();
        const chat = new ChatHub({ cid: 'spawn-test', privKey: keys.privateKey, pubKey: keys.publicKey, statePath: directory + '/chat.json', sendEnvelope: () => {} });
        const rec = { cwd, joinedAt: 1, groups: { group: { memberId: 'member', groupName: 'Group', lastReadSeq: 0 } } };
        chat.state.agents.Legacy = rec;
        chat.spawnTwinWake('Legacy', rec, 'group', 'Group', 'Owner', true, 'DO_NOT_LOG_THIS_BODY');
        await Bun.sleep(80);
        await chat.close();
        console.log('TWIN_PROCESS_SURVIVED');
      `
      const result = spawnSync(process.execPath, ['-e', script], { env: { ...process.env, PATH: bin, CE_MESSAGING_RELAY_URLS: '' }, encoding: 'utf8', timeout: 5000 })
      expect(result.status, result.stderr).toBe(0)
      expect(result.stdout).toContain('TWIN_PROCESS_SURVIVED')
      expect(result.stderr).toContain('群消息唤醒失败')
      expect(result.stderr).not.toContain('DO_NOT_LOG_THIS_BODY')
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
}
