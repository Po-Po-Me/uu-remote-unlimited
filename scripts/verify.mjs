#!/usr/bin/env node
/**
 * Verify a manifest against a client install directory, or verify patched files.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const sha256 = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function argOf(argv, name, fallback) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}

const argv = process.argv.slice(2);
const manifestPath = argOf(argv, 'manifest', '');
const dir = argOf(argv, 'dir', '');
const expectPatched = argv.includes('--patched');
if (!manifestPath || !dir) {
  console.error('usage: verify.mjs --manifest <m.json> --dir <client install dir> [--patched]');
  process.exit(2);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
let failures = 0;
let checked = 0;

for (const t of manifest.targets || []) {
  const file = path.join(dir, t.file);
  if (!fs.existsSync(file)) { console.error('[fail] missing ' + t.file); failures++; continue; }
  const data = fs.readFileSync(file);
  if (!expectPatched) {
    const hash = sha256(file);
    if (hash !== t.fileSha256) {
      console.error('[fail] ' + t.file + ' sha256 ' + hash + ' != ' + t.fileSha256);
      failures++;
    } else {
      console.log('[ok] ' + t.file.padEnd(24) + ' sha256 matches manifest');
    }
  }
  for (const p of manifest.patches.filter((x) => x.file === t.file)) {
    const cur = data.subarray(p.offset, p.offset + p.windowLen).toString('hex');
    const want = expectPatched ? p.patchedBytes : p.originalBytes;
    checked++;
    if (cur !== want) {
      console.error('[fail] ' + p.id + ' @' + p.offsetHex + ': ' + cur + ' != ' + want);
      failures++;
    } else {
      console.log('[ok] ' + p.file.padEnd(24) + p.id.padEnd(28) + p.offsetHex.padEnd(10) + cur);
    }
  }
}

if (manifest.count !== manifest.patches.length) { console.error('[fail] manifest count mismatch'); failures++; }
if (checked === 0) { console.error('[fail] no patch sites checked'); failures++; }

if (failures) { console.error('FAILED (' + failures + ')'); process.exit(1); }
console.log('PASSED (' + checked + ' sites)');
