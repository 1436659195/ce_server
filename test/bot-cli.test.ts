import { expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { botCliAvailable, type BotPlatform } from '../src/cli/bot-cli'

function fakeCli(platform: BotPlatform, exitCode = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'bot-cli-probe-'))
  const executable = join(dir, platform)
  const argumentsPath = join(dir, 'arguments.json')
  writeFileSync(executable, `#!/usr/bin/env bun\nimport { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(argumentsPath)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write('test-cli 1.0\\n');\nprocess.exit(${exitCode});\n`, { mode: 0o700 })
  return { executable, argumentsPath, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

for (const platform of ['claude', 'codex'] as const) {
  test(`${platform} availability probes only the selected executable version`, async () => {
    const f = fakeCli(platform)
    try {
      expect(await botCliAvailable(platform, f.executable)).toBe(true)
      expect(JSON.parse(readFileSync(f.argumentsPath, 'utf8'))).toEqual(['--version'])
    } finally { f.cleanup() }
  })
}

test('a CLI that exits unsuccessfully is unavailable even when it prints a version', async () => {
  const f = fakeCli('claude', 1)
  try { expect(await botCliAvailable('claude', f.executable)).toBe(false) }
  finally { f.cleanup() }
})

test('a missing executable is unavailable without attempting model execution', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-cli-missing-'))
  try { expect(await botCliAvailable('codex', join(dir, 'missing-cli'))).toBe(false) }
  finally { rmSync(dir, { recursive: true, force: true }) }
})
