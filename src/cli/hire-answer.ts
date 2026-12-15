import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexAppServer } from './bot-runtime/codex'
import { ClaudeRuntime } from './bot-runtime/claude'

export interface GuestQuestion {
  text: string
  signal: AbortSignal
  platform: 'codex' | 'claude'
  executable?: string
}

export async function answerGuest({ text, signal, platform, executable }: GuestQuestion) {
  signal.throwIfAborted()
  const cwd = mkdtempSync(join(tmpdir(), 'ce-guest-'))
  const options = { cwd, executable, onToolCall: async () => { throw Error('访客只支持文本问答') } }
  const client = platform === 'codex' ? new CodexAppServer(options) : new ClaudeRuntime({ ...options, guest: true })
  const abort = () => { void client.close().catch(() => {}) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const thread = await client.startThread({
      tools: [], ephemeral: true,
      instructions: '你在一次临时分享中提供纯文本问答。仅根据本次访客消息回答，不引用其他会话或个人资料，不执行操作，不调用工具。'
    })
    signal.throwIfAborted()
    const turn = await client.startTurn(thread, text)
    const result = await turn.done
    const answer = result.items?.filter(item => item.type === 'agentMessage').at(-1)?.text
    return {
      text: result.status === 'completed' && typeof answer === 'string' ? answer.trim() : '',
      tokens: result.usage?.totalTokens
    }
  } finally {
    signal.removeEventListener('abort', abort)
    await client.close().catch(() => {})
    rmSync(cwd, {recursive: true, force: true})
  }
}
