#!/usr/bin/env node
/**
 * Compiles the Jupyter-free `ce` CLI binary from sibling `ce-server-repo`
 * into `src-tauri/binaries/ce-<target-triple>` for Tauri v2 sidecar bundling.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const candidates = [
  resolve(root, '../ce-server-repo/.task-native-pty/src/cli/main.ts'),
  resolve(root, '../ce-server-repo/src/cli/main.ts'),
];
const entry = candidates.find((p) => existsSync(p));
if (!entry) {
  console.error('Could not find ce-server-repo/src/cli/main.ts');
  process.exit(1);
}

const isWin = process.platform === 'win32';
const triple = isWin
  ? 'x86_64-pc-windows-msvc.exe'
  : process.platform === 'darwin'
    ? process.arch === 'arm64'
      ? 'aarch64-apple-darwin'
      : 'x86_64-apple-darwin'
    : 'x86_64-unknown-linux-gnu';

const outDir = resolve(root, 'src-tauri/binaries');
mkdirSync(outDir, { recursive: true });
const outFile = resolve(outDir, `ce-${triple}`);

console.log(`[prepare-sidecar] ${entry} -> ${outFile}`);
execFileSync('bun', ['build', entry, '--compile', '--outfile', outFile], { stdio: 'inherit' });
console.log('[prepare-sidecar] done');
