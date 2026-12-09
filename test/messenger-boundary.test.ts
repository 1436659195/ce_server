import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
test('communication modules do not depend on task/model/runtime implementations', () => {
  const root=join(import.meta.dir,'../src/cli/messaging')
  for(const file of readdirSync(root).filter(f=>f.endsWith('.ts'))){
    const source=readFileSync(join(root,file),'utf8')
    expect(source).not.toMatch(/(?:from\s*|import\s*\()['"][^'"]*(?:bot-runtime|claude-agent-sdk|bot-tools|bot-permissions)/)
    expect(source).not.toMatch(/import\s*\{[^}]*\bspawn(?:Sync)?\b[^}]*\}\s*from/)
  }
})
