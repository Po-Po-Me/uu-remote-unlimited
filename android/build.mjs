#!/usr/bin/env node
/**
 * UU Remote Android — entitlement gate patch builder.
 *
 * Rebuilds a patched, signed APK from the official download:
 *   1. extract classes.dex
 *   2. baksmali -> smali
 *   3. apply two patches in Z4/a (the single local entitlement resolver)
 *   4. smali -> dex
 *   5. swap the dex back into the APK, keeping every other entry byte-identical
 *   6. zipalign + sign (uber-apk-signer)
 *
 * Requirements (all portable, nothing installed system-wide):
 *   JDK 17, baksmali-2.5.2.jar, smali-2.5.2.jar, uber-apk-signer-1.3.0.jar
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const root = path.resolve(here, '..');
const tools = path.join(root, 'tools');
const work = path.join(root, 'build');

const ANDROID_API = 'https://api.nrd.nie.163.com/api/v1/release/dl/2?channel=gwqd';

const PATCHES = [
  {
    id: 'grant_fallback',
    target: 'Z4/a.smali',
    method: 'w(Ljava/util/Map;Lvb/F;Lvb/s;J)Lvb/v;',
    find: '    :cond_32\n    :goto_32\n    const/4 p0, 0x0\n',
    replace: '    :cond_32\n    :goto_32\n' +
      '    new-instance p0, Lvb/A;\n' +
      '    const/4 v0, 0x0\n' +
      '    const/4 v1, 0x0\n' +
      '    sget-object v2, Lvb/s;->c:Lvb/s;\n' +
      '    const/4 v3, 0x1\n' +
      '    invoke-direct {p0, v0, v1, v2, v3}, Lvb/A;-><init>(Ljava/lang/Long;Ljava/lang/Long;Lvb/s;Z)V\n',
    why: 'The resolver returns null when the server did not grant a feature. Returning a non-expiring MEMBERSHIP grant instead makes every quality / frame-rate / input capability resolve as allowed.',
  },
  {
    id: 'value_allow_all',
    target: 'Z4/a.smali',
    method: 'z(ILjava/util/ArrayList;)Z',
    find: '.method public static final z(ILjava/util/ArrayList;)Z\n    .registers 5\n',
    replace: '.method public static final z(ILjava/util/ArrayList;)Z\n    .registers 5\n\n' +
      '    const/4 v0, 0x1\n' +
      '    return v0\n',
    why: 'Options such as 144 fps or the original-resolution preset are validated by looking for a vb/O grant that enumerates concrete values. Short-circuiting answers "this value is selectable" without touching the encoder.',
  },
];

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: 'inherit', ...opts });
}

function javaJar(jar, args) {
  run(path.join(tools, 'jdk/bin/java.exe'), ['-jar', path.join(tools, jar), ...args]);
}

function main() {
  const apkIn = process.argv[2] || path.join(work, 'uuyc.apk');
  const outDir = path.join(work, 'out');
  fs.mkdirSync(outDir, { recursive: true });

  if (!fs.existsSync(apkIn)) {
    console.error('missing official APK at ' + apkIn + ' (download: ' + ANDROID_API + ')');
    process.exit(1);
  }

  const smaliDir = path.join(work, 'smali');
  const dexOut = path.join(work, 'classes.dex');
  fs.rmSync(smaliDir, { recursive: true, force: true });

  console.log('[1/6] baksmali');
  run(path.join(tools, 'jdk/bin/java.exe'), ['-jar', path.join(tools, 'baksmali3.jar'), 'd', apkIn, '-o', smaliDir]);

  console.log('[2/6] applying ' + PATCHES.length + ' patches');
  for (const p of PATCHES) {
    const file = path.join(smaliDir, p.target);
    const src = fs.readFileSync(file, 'utf8');
    if (!src.includes(p.find)) {
      console.error('[fail] ' + p.id + ': anchor not found in ' + p.target);
      process.exit(1);
    }
    if (src.split(p.find).length - 1 !== 1) {
      console.error('[fail] ' + p.id + ': anchor is not unique');
      process.exit(1);
    }
    fs.writeFileSync(file, src.replace(p.find, p.replace));
    console.log('      ' + p.id + ' ok');
  }

  console.log('[3/6] smali -> dex');
  javaJar('smali3.jar', ['a', '--api', '26', smaliDir, '-o', dexOut]);

  console.log('[4/6] swapping dex');
  run(process.execPath, [path.join(root, 'scripts/apkreplace.mjs'), apkIn, path.join(outDir, 'patched.apk'), 'classes.dex', dexOut]);

  console.log('[5/6] signing');
  javaJar('uber-apk-signer.jar', ['--apks', path.join(outDir, 'patched.apk'), '--out', outDir]);

  console.log('[6/6] done');
  for (const f of fs.readdirSync(outDir)) console.log('      ' + f);
}

main();
