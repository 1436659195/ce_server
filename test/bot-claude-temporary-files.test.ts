import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { ClaudeRuntime } from '../src/cli/bot-runtime/claude'

const help = '--print --input-format --output-format --replay-user-messages --include-partial-messages --tools --allowedTools --setting-sources --settings --strict-mcp-config --mcp-config --system-prompt --append-system-prompt --agents --disable-slash-commands --resume --session-id --no-session-persistence --permission-mode'
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

function fixture(options: { startupError?: Error; streamError?: Error; processExit?: Promise<void>; fullAccess?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ce-claude-files-test-'))
  let captured!: Options
  let end!: () => void
  let exitRequested = false
  const ended = new Promise<void>(resolve => { end = resolve })
  const runtime = new ClaudeRuntime({
    cwd: directory,
    accessMode: options.fullAccess ? 'full-access' : undefined,
    onToolCall: async () => ({}),
    probe: async args => args[0] === '--version' ? '2.1.220 (Claude Code)' : help,
    query: ({ options: sdkOptions }) => {
      captured = sdkOptions
      if (options.startupError) throw options.startupError
      const messages = (async function* (): AsyncGenerator<SDKMessage> {
        if (options.streamError) throw options.streamError
        await ended
      })()
      return Object.assign(messages, {
        close: end,
        return: async () => {
          exitRequested = true
          await options.processExit
          return { done: true, value: undefined }
        },
      }) as unknown as Query
    },
  })
  cleanups.push(async () => { await runtime.close(); rmSync(directory, { recursive: true, force: true }) })
  const start = async () => {
    const thread = await runtime.startThread({ instructions: 'Use host tools only', tools: [], ephemeral: true })
    return runtime.startTurn(thread, 'probe')
  }
  return { runtime, start, get options() { return captured }, get exitRequested() { return exitRequested } }
}

test('Claude instances give child processes separate private temporary directories without changing the host environment', async () => {
  const original = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP }
  const first = fixture(), second = fixture()
  await first.start(); await second.start()
  const firstDirectory = first.options.env?.TMPDIR
  const secondDirectory = second.options.env?.TMPDIR
  expect(typeof firstDirectory).toBe('string')
  expect(typeof secondDirectory).toBe('string')
  expect(firstDirectory).not.toBe(secondDirectory)
  for (const [directory, client] of [[firstDirectory, first], [secondDirectory, second]] as const) {
    expect(client.options.env?.TMP).toBe(directory)
    expect(client.options.env?.TEMP).toBe(directory)
    const metadata = statSync(directory!)
    if (process.platform !== 'win32') expect(metadata.mode & 0o777).toBe(0o700)
    if (process.getuid) expect(metadata.uid).toBe(process.getuid())
    // Claude names inline settings by content hash; identical names must stay isolated.
    writeFileSync(join(directory!, 'claude-settings-same-content.json'), '{}')
  }
  await first.runtime.close()
  expect(existsSync(firstDirectory!)).toBe(false)
  expect(existsSync(join(secondDirectory!, 'claude-settings-same-content.json'))).toBe(true)
  expect({ TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP }).toEqual(original)
  await second.runtime.close()
  expect(existsSync(secondDirectory!)).toBe(false)
})

test('a synchronous SDK startup failure cleans its temporary directory and preserves the error', async () => {
  const failure = new Error('inline_settings_setup_failed')
  const client = fixture({ startupError: failure })
  await expect(client.start()).rejects.toBe(failure)
  expect(typeof client.options.env?.TMPDIR).toBe('string')
  expect(existsSync(client.options.env!.TMPDIR!)).toBe(false)
})

test('temporary files stay available until SDK process cleanup finishes', async () => {
  let release!: () => void
  const processExit = new Promise<void>(resolve => { release = resolve })
  const client = fixture({ processExit })
  await client.start()
  const directory = client.options.env?.TMPDIR
  expect(typeof directory).toBe('string')
  const closed = client.runtime.close()
  for (let n = 0; n < 20 && !client.exitRequested; n++) await Bun.sleep(1)
  expect(client.exitRequested).toBe(true)
  expect(existsSync(directory!)).toBe(true)
  release()
  await closed
  expect(existsSync(directory!)).toBe(false)
})

test('an asynchronous SDK failure cleans temporary files and keeps authentication diagnostics', async () => {
  const client = fixture({ streamError: new Error('401 authentication failed') })
  const turn = await client.start()
  await expect(turn.done).rejects.toThrow(/登录|认证/)
  expect(typeof client.options.env?.TMPDIR).toBe('string')
  await client.runtime.close()
  expect(existsSync(client.options.env!.TMPDIR!)).toBe(false)
})

test('full-access Claude workers also own and clean their subprocess temporary files', async () => {
  const client = fixture({ fullAccess: true })
  await client.start()
  const directory = client.options.env?.TMPDIR
  expect(typeof directory).toBe('string')
  expect(existsSync(directory!)).toBe(true)
  await client.runtime.close()
  expect(existsSync(directory!)).toBe(false)
})
