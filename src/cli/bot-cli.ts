/** Shared model CLI availability probe; digital people execute through bot-runtime/service. */
import { spawnSync } from 'node:child_process'

export type BotPlatform = 'claude' | 'codex'

export async function botCliAvailable(platform: BotPlatform, executable: string = platform): Promise<boolean> {
  const result = spawnSync(executable, ['--version'], { timeout: 5000, stdio: 'ignore' })
  return !result.error && result.status === 0
}
