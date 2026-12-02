#!/usr/bin/env bash
# UU远程 Android 去限制补丁 —— 在 Linux runner 上跑（GitHub Actions 的 ubuntu-latest）
# 用法: bash android-patch.sh [path/to/uuyc.apk]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
APK="${1:-$ROOT/build/uuyc.apk}"
# 传进来的可能是相对路径，先转绝对，避免后面 cd 之后失效
APK="$(cd "$(dirname "$APK")" && pwd)/$(basename "$APK")"
TOOLS="$ROOT/tools"
WORK="$ROOT/work"
OUT="$ROOT/build/out"
mkdir -p "$OUT" "$WORK"

BAK="$TOOLS/baksmali.jar"
SMALI="$TOOLS/smali.jar"
SIGNER="$TOOLS/uber-apk-signer.jar"

# 本地有便携 JDK 就用它；GitHub runner 上由 setup-java 提供系统 java
if [ -x "$TOOLS/jdk/bin/java" ]; then JAVA="$TOOLS/jdk/bin/java"; else JAVA="java"; fi

info() { printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }

info "0. 环境"
"$JAVA" -version 2>&1 | head -2
ls -l "$APK"

info "1. 解出 dex"
cd "$WORK"
rm -rf dex smali-app out && mkdir -p dex smali-app
unzip -o -q "$APK" 'classes*.dex' -d dex
ls -lh dex

info "2. 反编译 + 定位 Z4/a"
TARGET=""
for f in dex/classes*.dex; do
  name="$(basename "$f" .dex)"
  out="smali-app/$name"
  "$JAVA" -jar "$BAK" d "$f" -o "$out"
  if [ -f "$out/Z4/a.smali" ]; then
    TARGET="$out/Z4/a.smali"
    DEXNAME="$name"
    echo "   命中: $TARGET  (来自 $f)"
    break
  fi
done
if [ -z "${TARGET:-}" ]; then
  echo "[x] 没找到 Z4/a.smali，版本可能不同"; exit 1
fi

info "3. 检查锚点"
grep -n "method public static final w(Ljava/util/Map;Lvb/F;Lvb/s;J)Lvb/v;" "$TARGET" || true
grep -n "method public static final z(ILjava/util/ArrayList;)Z" "$TARGET" || true
grep -n ":cond_32\|:goto_32" "$TARGET" | head -6 || true

info "4. 打补丁"
python3 - "$TARGET" <<'PY'
import sys, re, pathlib
p = pathlib.Path(sys.argv[1]); src = p.read_text(); orig = src

SIGW = "public static final w(Ljava/util/Map;Lvb/F;Lvb/s;J)Lvb/v;"
_i = src.index(SIGW); _j = src.index(".end method", _i)
body = src[_i:_j]

# 这个方法 .registers 只有 6：5 个参数占满 v1..v5，只剩 v0 一个局部。
# 不能凭空拿 v0..v3 当局部（会把 new 出来的对象覆盖成 null）。
# :cond_32 处参数已用完，直接复用 v0..v4（v1..v4 即 p0..p3），寄存器列表连续。
find1 = "    :cond_32\n    :goto_32\n    const/4 p0, 0x0\n"
repl1 = ("    :cond_32\n    :goto_32\n"
         "    new-instance v0, Lvb/A;\n\n"
         "    const/4 v1, 0x0\n\n"
         "    const/4 v2, 0x0\n\n"
         "    sget-object v3, Lvb/s;->c:Lvb/s;\n\n"
         "    const/4 v4, 0x1\n\n"
         "    invoke-direct {v0, v1, v2, v3, v4}, Lvb/A;-><init>(Ljava/lang/Long;Ljava/lang/Long;Lvb/s;Z)V\n")

if find1 in body:
    body = body.replace(find1, repl1, 1)
    if "    return-object p0\n" in body:
        body = body.replace("    return-object p0\n", "    return-object v0\n", 1)
        print("   [1] grant_fallback: 精确命中 + 返回值改为 v0")
    else:
        print("   [1] grant_fallback: 命中，但没找到 return-object p0")
    src = src[:_i] + body + src[_j:]
else:
    print("   [!] 补丁 1 锚点未命中")

find2 = ".method public static final z(ILjava/util/ArrayList;)Z\n    .registers 5\n"
repl2 = (".method public static final z(ILjava/util/ArrayList;)Z\n    .registers 5\n\n"
         "    const/4 v0, 0x1\n    return v0\n")
if find2 in src:
    src = src.replace(find2, repl2, 1); print("   [2] value_allow_all: 精确命中")
else:
    m = re.search(r"\.method public static final z\(ILjava/util/ArrayList;\)Z\n    \.registers \d+\n", src)
    if m:
        src = src.replace(m.group(0), repl2, 1); print("   [2] value_allow_all: 正则兜底")
    else:
        print("   [!] 补丁 2 锚点未命中")

p.write_text(src)
print(f"   文件字节变化: {len(src) - len(orig):+d}")
PY

info "5. 回编译 (--api 26 -> dex.038)"
"$JAVA" -jar "$SMALI" a --api 26 "smali-app/$DEXNAME" -o "$WORK/new.dex"
python3 - <<'PY'
d = open('new.dex', 'rb').read(8)
ver = d[4:7].decode('ascii', errors='replace').replace('\x00', '')
print("   dex magic:", d[:8].hex(), "-> version", ver)
if ver != '038':
    print("   [!] dex 版本不是 038，Android 8+ 可能闪退，检查 smali --api 参数")
PY

info "6. 换回 APK"
python3 - "$APK" "$WORK/new.dex" "$DEXNAME.dex" "$OUT/uu-remote-android-unlimited-unsigned.apk" <<'PY'
import sys, zipfile
src, dex, dexname, dst = sys.argv[1:5]
newdex = open(dex, 'rb').read()
hit = 0
with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, 'w') as zout:
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename == dexname:
            data = newdex; hit += 1
        zi = zipfile.ZipInfo(item.filename, item.date_time)
        zi.compress_type = item.compress_type
        zi.external_attr = item.external_attr
        zi.internal_attr = item.internal_attr
        zi.create_system = item.create_system
        zout.writestr(zi, data)
print(f"   替换 {dexname}: {hit} 处")
PY

info "7. 签名"
if command -v zipalign >/dev/null 2>&1; then
  zipalign -f -p 4 "$OUT/uu-remote-android-unlimited-unsigned.apk" "$OUT/aligned.apk" || true
  [ -f "$OUT/aligned.apk" ] && mv -f "$OUT/aligned.apk" "$OUT/uu-remote-android-unlimited-unsigned.apk"
fi
"$JAVA" -jar "$SIGNER" --apks "$OUT/uu-remote-android-unlimited-unsigned.apk" --out "$OUT" || true

info "8. 产物"
ls -lh "$OUT"
sha256sum "$OUT"/*.apk || true
