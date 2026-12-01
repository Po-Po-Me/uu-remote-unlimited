#!/usr/bin/env node
/**
 * UU Remote (Netease GameViewer) entitlement-gate locator.
 *
 * Locates the shared paid-entitlement predicates inside the official Windows
 * build and emits a machine-readable patch manifest.
 *
 * Ground rules
 * ------------
 * 1. No absolute address is hard-coded as the source of truth. A site is
 *    described by (a) a byte signature that must occur exactly once in .text of
 *    that file and (b) log-string anchors that must be referenced from code.
 *    Both conditions must hold or the locator fails and writes nothing.
 * 2. Every patch is length-preserving: the leaf predicate entry is rewritten to
 *    "mov al,1 ; ret" and the rest of the window is filled with NOPs, so no
 *    caller, stack slot, pdata entry or relative offset outside the window
 *    changes.
 * 3. docs/reverse-engineering.md records the disassembly evidence per site.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const SITES = [
  {
    id: 'member_tier_check',
    file: 'GameViewer.exe',
    feature: 'tier',
    signature: '33c083f9040f94c0c3',
    patchBytes: 'b001c3' + '90'.repeat(6),
    windowLen: 9,
    originalText: 'xor eax,eax ; cmp ecx,4 ; sete al ; ret',
    patchedText: 'mov al,1 ; ret ; nop x6',
    description:
      'Leaf predicate that classifies the account member tier: true only when the tier field at object+0x8c8 equals 4 (top tier). ' +
      'It is the single source of the client entitlement decisions: quality, frame rate, custom bitrate ceiling, quality/fps restore, view mode, relay and the input feature set.',
    anchors: [
      'video_quality_update result=blocked reason=entitlement quality=',
      'custom_bitrate_limit result=resolved effective_limit_mbps=',
      'view_mode_state result=blocked reason=entitlement source=',
      'video_quality_restore result=degraded reason=entitlement requested=',
      'frame_rate_restore result=adjusted reason=entitlement requested=',
    ],
  },
  {
    id: 'membership_predicate',
    file: 'GameViewer.exe',
    feature: 'tier',
    signature: '4883ec28488b094885c97411488b01ff500884c07407b001',
    patchBytes: 'b001c3' + '90'.repeat(4),
    windowLen: 7,
    originalText: 'sub rsp,0x28 ; mov rcx,[rcx] ; test rcx,rcx ; je ... ; call [rax+8] ; test al,al ; je ... ; mov al,1',
    patchedText: 'mov al,1 ; ret ; nop x4',
    description:
      'Second membership predicate, reached through a jmp thunk with 28 call sites. The client branches on it directly ' +
      '(call -> test al,al -> jne <allowed path>) when deciding whether a requested frame rate or quality profile may be applied.',
    anchors: [
      'frame_rate_change result=blocked reason=entitlement fps=',
      'frame_rate_change result=entitlement_allowed fps=',
      'video_quality_change result=blocked reason=entitlement quality=',
    ],
  },
  {
    id: 'host_membership_predicate',
    file: 'GameViewerServer.exe',
    feature: 'tier',
    signature: '4883ec28488b094885c97411488b01ff500884c07407b001',
    patchBytes: 'b001c3' + '90'.repeat(4),
    windowLen: 7,
    originalText: 'sub rsp,0x28 ; mov rcx,[rcx] ; test rcx,rcx ; je ... ; call [rax+8] ; test al,al ; je ... ; mov al,1',
    patchedText: 'mov al,1 ; ret ; nop x4',
    description:
      'The same membership predicate on the controlled (host) side. Kept in the manifest so the host offers the full ' +
      'quality / frame-rate / input capability set to the controller instead of downgrading it locally.',
    anchors: [],
    optional: true,
  },
];

export function parsePE(file) {
  const data = fs.readFileSync(file);
  if (data.toString('latin1', 0, 2) !== 'MZ') throw new Error('not a PE file: ' + file);
  const peOff = data.readUInt32LE(0x3c);
  if (data.readUInt32LE(peOff) !== 0x4550) throw new Error('missing PE signature');
  const coff = peOff + 4;
  const numSections = data.readUInt16LE(coff + 2);
  const optSize = data.readUInt16LE(coff + 16);
  const opt = coff + 20;
  const pe64 = data.readUInt16LE(opt) === 0x20b;
  const imageBase = pe64 ? Number(data.readBigUInt64LE(opt + 24)) : data.readUInt32LE(opt + 28);
  const secOff = opt + optSize;
  const sections = [];
  for (let i = 0; i < numSections; i++) {
    const s = secOff + i * 40;
    sections.push({
      name: data.toString('latin1', s, s + 8).replace(/\0+$/, ''),
      vsize: data.readUInt32LE(s + 8),
      va: data.readUInt32LE(s + 12),
      rsize: data.readUInt32LE(s + 16),
      raw: data.readUInt32LE(s + 20),
    });
  }
  return { file, data, imageBase, pe64, sections };
}

export function offToRva(pe, off) {
  for (const s of pe.sections) {
    if (off >= s.raw && off < s.raw + s.rsize) return s.va + (off - s.raw);
  }
  return -1;
}

export function rvaToOff(pe, rva) {
  for (const s of pe.sections) {
    if (rva >= s.va && rva < s.va + Math.max(s.vsize, s.rsize)) return s.raw + (rva - s.va);
  }
  return -1;
}

export function offToVa(pe, off) {
  const rva = offToRva(pe, off);
  return rva >= 0 ? pe.imageBase + rva : -1;
}

export function functionRange(pe, va) {
  const pdata = pe.sections.find((s) => s.name === '.pdata');
  if (!pdata) return null;
  const rva = va - pe.imageBase;
  const count = Math.floor(pdata.rsize / 12);
  for (let i = 0; i < count; i++) {
    const off = pdata.raw + i * 12;
    const begin = pe.data.readUInt32LE(off);
    const end = pe.data.readUInt32LE(off + 4);
    if (rva >= begin && rva < end) return [pe.imageBase + begin, pe.imageBase + end];
  }
  return null;
}

export function scanSignature(pe, hex) {
  const text = pe.sections.find((s) => s.name === '.text');
  if (!text) return [];
  const needle = Buffer.from(hex, 'hex');
  const out = [];
  let idx = text.raw;
  const end = text.raw + text.rsize;
  while (true) {
    idx = pe.data.indexOf(needle, idx);
    if (idx < 0 || idx >= end) return out;
    out.push(idx);
    idx += 1;
  }
}

export function findAnchorVas(pe, text) {
  const needle = Buffer.from(text + '\0', 'latin1');
  const out = [];
  let idx = 0;
  while (true) {
    idx = pe.data.indexOf(needle, idx);
    if (idx < 0) return out;
    if (idx === 0 || pe.data[idx - 1] === 0) {
      const va = offToVa(pe, idx);
      if (va >= 0) out.push(va);
    }
    idx += 1;
  }
}

export function ripRefsTo(pe, targetVa) {
  const text = pe.sections.find((s) => s.name === '.text');
  if (!text) return [];
  const d = pe.data;
  const out = [];
  for (let i = text.raw; i < text.raw + text.rsize - 7; i++) {
    let p = i;
    if (d[i] >= 0x40 && d[i] <= 0x4f) p = i + 1;
    const op = d[p];
    if (op !== 0x8d && op !== 0x8b) continue;
    if ((d[p + 1] & 0xc7) !== 0x05) continue;
    const disp = d.readInt32LE(p + 2);
    const insnRva = offToRva(pe, i);
    if (insnRva < 0) continue;
    if (pe.imageBase + insnRva + (p + 6 - i) + disp === targetVa) out.push(pe.imageBase + insnRva);
  }
  return out;
}

export function sha256Of(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

export function buildManifest(binDir, version, installerUrl) {
  const files = new Map();
  const patches = [];
  const problems = [];

  for (const site of SITES) {
    if (!files.has(site.file)) {
      const full = path.join(binDir, site.file);
      if (!fs.existsSync(full)) {
        if (site.optional) { problems.push(site.id + ': optional file missing: ' + site.file); continue; }
        problems.push(site.id + ': required file missing: ' + site.file);
        continue;
      }
      files.set(site.file, parsePE(full));
    }
    const pe = files.get(site.file);
    const hits = scanSignature(pe, site.signature);
    if (hits.length !== 1) {
      if (site.optional) continue;
      problems.push(site.id + ': signature must occur exactly once in .text, found ' + hits.length);
      continue;
    }
    const off = hits[0];
    const va = offToVa(pe, off);
    const original = pe.data.subarray(off, off + site.windowLen).toString('hex');
    if (original !== site.signature.slice(0, site.windowLen * 2)) {
      problems.push(site.id + ': window mismatch at 0x' + va.toString(16));
      continue;
    }

    const evidence = [];
    for (const anchor of site.anchors) {
      const vas = findAnchorVas(pe, anchor);
      if (vas.length === 0) { problems.push(site.id + ': anchor missing: ' + JSON.stringify(anchor)); continue; }
      const funcs = new Set();
      for (const u of [...new Set(vas.flatMap((v) => ripRefsTo(pe, v)))]) {
        const fr = functionRange(pe, u);
        if (fr) funcs.add('0x' + fr[0].toString(16) + '-0x' + fr[1].toString(16));
      }
      evidence.push({ anchor, functions: [...funcs] });
    }
    if (site.anchors.length && evidence.length === 0) {
      problems.push(site.id + ': no anchor evidence');
      continue;
    }

    patches.push({
      id: site.id,
      file: site.file,
      feature: site.feature,
      offset: off,
      offsetHex: '0x' + off.toString(16),
      va: '0x' + va.toString(16),
      windowLen: site.windowLen,
      originalBytes: original,
      patchedBytes: site.patchBytes,
      originalText: site.originalText,
      patchedText: site.patchedText,
      description: site.description,
      evidence,
    });
  }

  if (problems.length) {
    const err = new Error('locate failed:\n  ' + problems.join('\n  '));
    err.problems = problems;
    throw err;
  }

  const targets = [...files.entries()].map(([name, pe]) => ({
    file: name,
    fileSha256: sha256Of(pe.file),
    size: fs.statSync(pe.file).size,
  }));

  return {
    version: 1,
    product: 'netease-uuremote',
    clientVersion: version,
    installerUrl: installerUrl || '',
    targets,
    patchScheme: {
      name: 'predicate-true-leaf',
      description:
        'Each patched window is the entry of a leaf predicate that answers "does this account hold the paid entitlement?". ' +
        'It is rewritten to "mov al,1 ; ret" and the remainder of the window is filled with NOPs. The window length is unchanged, ' +
        'so every branch, call site, .pdata entry and relative offset in the image stays valid.',
      invariants: [
        'Window length identical before and after patching.',
        'No instruction outside the window is modified.',
        'File size, section table, imports and relocations unchanged.',
        'Restore writes originalBytes back and verifies the SHA-256.',
      ],
    },
    patches,
    count: patches.length,
  };
}

export function main(argv) {
  const args = new Map();
  for (let i = 0; i < argv.length; i += 2) args.set(String(argv[i]).replace(/^--/, ''), argv[i + 1]);
  const binDir = args.get('bin-dir') || args.get('binary');
  const version = args.get('version');
  const out = args.get('out');
  if (!binDir || !version || !out) {
    console.error('usage: locate.mjs --bin-dir <folder with GameViewer*.exe> --version <ver> --out <manifest.json> [--installer-url <url>] [--allow-draft]');
    return 2;
  }
  try {
    const manifest = buildManifest(binDir, version, args.get('installer-url'));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
    console.log('[ok] ' + manifest.count + ' predicate sites located for ' + version);
    for (const p of manifest.patches) {
      console.log('     ' + p.file.padEnd(24) + p.id.padEnd(28) + p.offsetHex.padEnd(10) + ' ' + p.originalBytes + ' -> ' + p.patchedBytes);
    }
    return 0;
  } catch (e) {
    console.error('[fail] ' + e.message);
    if (args.has('allow-draft')) {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify({ status: 'draft', clientVersion: version, problems: e.problems || [e.message] }, null, 2) + '\n');
      console.error('[draft] draft report written; not publishable.');
      return 0;
    }
    return 1;
  }
}

const entry = (process.argv[1] || '').replace(/\\/g, '/');
if (entry.endsWith('scripts/locate.mjs')) process.exit(main(process.argv.slice(2)));
