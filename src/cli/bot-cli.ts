/** Shared model CLI availability probe; digital people execute through bot-runtime/service. */
import { execFile } from 'node:child_process'

export type BotPlatform = 'claude' | 'codex'

export async function botCliAvailable(platform: BotPlatform, executable: string = platform): Promise<boolean> {
  return new Promise(resolve => execFile(executable, ['--version'], { timeout: 5000, windowsHide: true }, error => resolve(!error)))
}
