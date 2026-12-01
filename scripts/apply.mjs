#!/usr/bin/env node
/**
 * Apply / restore / dry-run the UU Remote entitlement patch set.
 *
 * Touches only the files listed in the manifest inside the client directory it
 * is given, always keeps a byte-exact backup (<file>.uu-original), verifies the
 * SHA-256 of every input before writing, and restores with a hash check.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const BAK = '.uu-original';
const sha256File = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function argOf(argv, name, fallback) {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}

const argv = process.argv.slice(2);
const args = {
  dir: argOf(argv, 'dir', ''),
  manifest: argOf(argv, 'manifest', ''),
  dryRun: argv.includes('--dry-run'),
  restore: argv.includes('--restore'),
  force: argv.includes('--force'),
};

function fail(msg) {
  console.error('[error] ' + msg);
  process.exit(1);
}

function main() {
  if (!args.manifest) fail('missing --manifest <manifest.json>');
  if (!args.dir) fail('missing --dir <client install directory>');
  if (!fs.existsSync(args.dir)) fail('install directory not found: ' + args.dir);

  const manifest = JSON.parse(fs.readFileSync(args.manifest, 'utf8'));
  if (manifest.status === 'draft') fail('this manifest is a draft and must not be applied');

  const targets = manifest.targets || [];
  if (!targets.length) fail('manifest lists no target files');

  let touched = 0;
  let skipped = 0;

  for (const t of targets) {
    const file = path.join(args.dir, t.file);
    const backup = file + BAK;
    if (!fs.existsSync(file)) {
      if (args.restore) { console.log('[i] ' + t.file + ' : missing, nothing to restore'); continue; }
      fail('missing target file: ' + file);
    }

    if (args.restore) {
      if (!fs.existsSync(backup)) { console.log('[i] ' + t.file + ' : no backup, nothing to restore'); continue; }
      const have = sha256File(backup);
      if (have !== t.fileSha256 && !args.force) fail(t.file + ': backup hash mismatch (' + have + ')');
      if (!args.dryRun) fs.copyFileSync(backup, file);
      console.log('[ok] ' + t.file.padEnd(24) + ' restored' + (args.dryRun ? ' (dry run)' : ''));
      touched++;
      continue;
    }

    const have = sha256File(file);
    console.log('[i] ' + t.file.padEnd(24) + ' sha256 ' + have);
    if (have !== t.fileSha256) {
      if (args.force) {
        console.log('[!] ' + t.file + ' : build mismatch, continuing because --force was given');
      } else {
        fail(t.file + ': build mismatch. This patch set targets ' + manifest.clientVersion +
          '. Re-run the GitHub Actions workflow for your build instead of forcing.');
      }
    }

    const data = fs.readFileSync(file);
    const planned = [];
    for (const p of manifest.patches.filter((x) => x.file === t.file)) {
      const cur = data.subarray(p.offset, p.offset + p.windowLen).toString('hex');
      if (cur === p.patchedBytes) planned.push({ p, state: 'already-patched' });
      else if (cur === p.originalBytes) planned.push({ p, state: 'pending' });
      else fail(p.id + ' @' + p.offsetHex + ': unexpected bytes (' + cur + '); refusing to patch');
    }
    if (!planned.length) { console.log('[i] ' + t.file.padEnd(24) + ' no sites in manifest'); continue; }

    for (const x of planned) {
      console.log('    ' + x.p.id.padEnd(28) + x.p.offsetHex.padEnd(10) + x.state);
    }
    const pending = planned.filter((x) => x.state === 'pending');
    if (!pending.length) { skipped++; continue; }
    if (args.dryRun) { console.log('[ok] dry run: no bytes written'); continue; }

    if (!fs.existsSync(backup)) {
      fs.copyFileSync(file, backup);
      console.log('    backup   ' + backup);
    } else {
      console.log('    backup   reusing ' + backup);
    }
    const out = Buffer.from(data);
    for (const x of pending) Buffer.from(x.p.patchedBytes, 'hex').copy(out, x.p.offset);
    fs.writeFileSync(file, out);
    console.log('[ok] ' + t.file.padEnd(24) + ' patched ' + pending.length + ' site(s), sha256 ' + sha256File(file));
    touched++;
  }

  if (args.restore) {
    console.log('[ok] restore finished (' + touched + ' file(s))');
  } else if (args.dryRun) {
    console.log('[ok] dry run finished');
  } else {
    console.log('[ok] done: ' + touched + ' file(s) patched, ' + skipped + ' already patched');
    console.log('[i] restore with: node apply.mjs --restore --dir "' + args.dir + '" --manifest "' + args.manifest + '" (or scripts/apply.mjs from the repo)');
  }
}

main();
