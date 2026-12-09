#!/usr/bin/env node
/**
 * Copies Mori V3 felt avatars and icons from sibling repos into `public/`
 * and prepares standard PNG sizes for `src-tauri/icons/`.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const srcDirs = [
  resolve(root, '../ce-platform-app-v3/public'),
  resolve(root, '../ce-server-repo/docs/windows-prototype/assets'),
];

const assetRoot = srcDirs.find((d) => existsSync(join(d, 'avatars')));
if (!assetRoot) {
  console.error('Could not find Mori V3 avatars directory in sibling repos.');
  process.exit(1);
}

const pubDir = join(root, 'public');
const pubAvatars = join(pubDir, 'avatars');
mkdirSync(pubAvatars, { recursive: true });

for (const name of ['mori-icon.svg', 'mori-icon-512.png']) {
  const from = join(assetRoot, name);
  if (existsSync(from)) copyFileSync(from, join(pubDir, name));
}

for (const file of readdirSync(join(assetRoot, 'avatars'))) {
  if (file.endsWith('.webp')) {
    copyFileSync(join(assetRoot, 'avatars', file), join(pubAvatars, file));
  }
}

console.log(`[sync-assets] synced from ${assetRoot} -> ${pubDir}`);
