// Unit tests for the locator and the patcher. No vendor binary required.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const scripts = path.join(root, 'scripts');

function makeSyntheticPE(signature) {
  const peOff = 0x40;
  const optSize = 0xf0;
  const secTableOff = peOff + 24 + optSize;
  const rawText = 0x200;
  const textSize = 0x200;
  const buf = Buffer.alloc(rawText + textSize);
  buf.write('MZ', 0, 'latin1');
  buf.writeUInt32LE(peOff, 0x3c);
  buf.writeUInt32LE(0x4550, peOff);
  const coff = peOff + 4;
  buf.writeUInt16LE(0x8664, coff);
  buf.writeUInt16LE(1, coff + 2);
  buf.writeUInt16LE(optSize, coff + 16);
  const opt = coff + 20;
  buf.writeUInt16LE(0x20b, opt);
  buf.writeBigUInt64LE(0x140000000n, opt + 24);
  buf.writeUInt32LE(0x1000, opt + 32);
  buf.writeUInt32LE(rawText, opt + 36);
  buf.writeUInt32LE(0x200, opt + 56);
  buf.writeUInt32LE(rawText, opt + 60);
  const sec = secTableOff;
  buf.write('.text', sec, 'latin1');
  buf.writeUInt32LE(textSize, sec + 8);
  buf.writeUInt32LE(0x1000, sec + 12);
  buf.writeUInt32LE(textSize, sec + 16);
  buf.writeUInt32LE(rawText, sec + 20);
  Buffer.from(signature, 'hex').copy(buf, rawText + 0x10);
  buf.fill(0xcc, rawText + 0x10 + signature.length / 2, rawText + textSize);
  return { buf, offset: rawText + 0x10 };
}

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'uu-'));

test('apply and restore round-trip on a synthetic image', () => {
  const signature = '33c083f9040f94c0c3';
  const patched = 'b001c3909090909090';
  const { buf, offset } = makeSyntheticPE(signature);
  const dir = tmpDir();
  const file = path.join(dir, 'GameViewer.exe');
  fs.writeFileSync(file, buf);

  const manifest = {
    version: 1,
    product: 'netease-uuremote',
    clientVersion: 'test',
    targets: [{ file: 'GameViewer.exe', fileSha256: crypto.createHash('sha256').update(buf).digest('hex'), size: buf.length }],
    patches: [{
      id: 'member_tier_check', file: 'GameViewer.exe', feature: 'tier',
      offset, offsetHex: '0x' + offset.toString(16), windowLen: 9,
      originalBytes: signature, patchedBytes: patched,
    }],
    count: 1,
  };
  const manifestPath = path.join(dir, 'm.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));

  execFileSync(process.execPath, [path.join(scripts, 'apply.mjs'), '--dir', dir, '--manifest', manifestPath], { stdio: 'pipe' });
  assert.equal(fs.readFileSync(file).subarray(offset, offset + 9).toString('hex'), patched, 'bytes patched');

  execFileSync(process.execPath, [path.join(scripts, 'verify.mjs'), '--manifest', manifestPath, '--dir', dir, '--patched'], { stdio: 'pipe' });

  execFileSync(process.execPath, [path.join(scripts, 'apply.mjs'), '--restore', '--dir', dir, '--manifest', manifestPath], { stdio: 'pipe' });
  assert.equal(fs.readFileSync(file).subarray(offset, offset + 9).toString('hex'), signature, 'bytes restored');
  assert.equal(crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    manifest.targets[0].fileSha256, 'hash restored');
});

test('apply refuses a mismatched build', () => {
  const { buf, offset } = makeSyntheticPE('33c083f9040f94c0c3');
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'GameViewer.exe'), buf);
  const manifest = {
    version: 1, product: 'netease-uuremote', clientVersion: 'test',
    targets: [{ file: 'GameViewer.exe', fileSha256: '0'.repeat(64), size: buf.length }],
    patches: [{ id: 'x', file: 'GameViewer.exe', offset, offsetHex: '0x' + offset.toString(16), windowLen: 9, originalBytes: '33c083f9040f94c0c3', patchedBytes: 'b001c3909090909090' }],
    count: 1,
  };
  const manifestPath = path.join(dir, 'm.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => execFileSync(process.execPath,
    [path.join(scripts, 'apply.mjs'), '--dir', dir, '--manifest', manifestPath], { stdio: 'pipe' }));
});

test('locator rejects an unknown binary instead of guessing', () => {
  const { buf } = makeSyntheticPE('9090909090');
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'GameViewer.exe'), buf);
  const out = path.join(dir, 'm.json');
  assert.throws(() => execFileSync(process.execPath,
    [path.join(scripts, 'locate.mjs'), '--bin-dir', dir, '--version', 'test', '--out', out], { stdio: 'pipe' }));
  assert.equal(fs.existsSync(out), false, 'no manifest written on failure');
});

test('manifest in the repo is self-consistent', () => {
  const patchDir = path.join(root, 'patches');
  const names = fs.readdirSync(patchDir).filter((f) => f.endsWith('.json'));
  assert.ok(names.length > 0, 'at least one manifest exists');
  for (const name of names) {
    const m = JSON.parse(fs.readFileSync(path.join(patchDir, name), 'utf8'));
    assert.equal(m.count, m.patches.length, name + ': count matches');
    for (const p of m.patches) {
      assert.equal(p.patchedBytes.length, p.windowLen * 2, name + ': ' + p.id + ' patch length');
      assert.equal(p.originalBytes.length, p.windowLen * 2, name + ': ' + p.id + ' original length');
      assert.ok(p.patchedBytes.startsWith('b001c3'), name + ': ' + p.id + ' patch shape');
    }
  }
});
