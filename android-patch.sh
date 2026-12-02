#!/usr/bin/env bash
# ============================================================================
# UU远程 Android 去限制补丁 —— 锚点驱动构建脚本
#
# 设计原则：
#   1. 每处补丁都用"方法签名 / 特征指令 / 字符串"定位，不写死偏移和行号
#   2. 锚点对不上 -> 明确报 FAIL 并退出，绝不静默跳过（静默跳过是最大的坑）
#   3. 已打过 -> 报 SKIP，可以重复执行
#   4. 最后打印完整状态表，版本升级时一眼看出哪处失效了
#
# 用法:
#   bash android-patch.sh [apk路径]
#   UU_KEYSTORE=/path/to/keystore UU_KS_PASS=xxx UU_KS_ALIAS=uu bash android-patch.sh
#
# 依赖: java17 / baksmali-3.0.10 / smali-3.0.10 / uber-apk-signer-1.3.0
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
APK="${1:-$ROOT/build/uuyc.apk}"
[ -f "$APK" ] || { echo "[x] APK 不存在: $APK"; exit 1; }
APK="$(cd "$(dirname "$APK")" && pwd)/$(basename "$APK")"

TOOLS="${UU_TOOLS:-$ROOT/tools}"
WORK="$ROOT/work"
OUT="$ROOT/build/out"
mkdir -p "$WORK" "$OUT"

BAK="$TOOLS/baksmali.jar"
SMALI="$TOOLS/smali.jar"
SIGNER="$TOOLS/uber-apk-signer.jar"
if [ -x "$TOOLS/jdk/bin/java" ]; then JAVA="$TOOLS/jdk/bin/java"; else JAVA="java"; fi

info() { printf '\n\033[1;36m== %s ==\033[0m\n' "$*"; }
ok()   { printf '   \033[1;32m[OK]\033[0m   %s\n' "$*"; }
skip() { printf '   \033[1;35m[SKIP]\033[0m %s\n' "$*"; }
fail() { printf '   \033[1;31m[FAIL]\033[0m %s\n' "$*"; }

# ---------------------------------------------------------------- 0. 环境
info "0. 环境"
"$JAVA" -version 2>&1 | head -2
ls -lh "$APK"
echo "APK sha256: $(sha256sum "$APK" | cut -d' ' -f1)"

# ---------------------------------------------------------------- 1. 解包
info "1. 解出 dex"
cd "$WORK"
rm -rf dex smali-app && mkdir -p dex smali-app
unzip -o -q "$APK" 'classes*.dex' -d dex
ls -lh dex

# ---------------------------------------------------------------- 2. 反编译
info "2. 反编译"
for f in dex/classes*.dex; do
  name="$(basename "$f" .dex)"
  "$JAVA" -Xmx3g -jar "$BAK" d "$f" -o "smali-app/$name"
  echo "   $name -> smali-app/$name ($(find "smali-app/$name" -name '*.smali' | wc -l) 个类)"
done

# ---------------------------------------------------------------- 3. 打补丁
info "3. 应用补丁（锚点定位）"
python3 "$ROOT/patch_android.py" "$WORK/smali-app" || { echo; echo "[x] 补丁阶段失败，见上面 FAIL 项"; exit 2; }

# ---------------------------------------------------------------- 4. 回编译
info "4. 回编译 dex"
for d in smali-app/*/; do
  name="$(basename "$d")"
  "$JAVA" -Xmx3g -jar "$SMALI" a --api 26 "$d" -o "$WORK/$name.new.dex"
  ver=$(head -c 8 "$WORK/$name.new.dex" | od -A n -t x1 | tr -d ' \n')
  echo "   $name -> $WORK/$name.new.dex  magic=$ver"
  case "$ver" in
    6465780a30333800*) ;;
    *) echo "   [x] $name 的 dex 版本不是 038，Android 8+ 会闪退"; exit 3 ;;
  esac
done

# ---------------------------------------------------------------- 5. 换回 APK
info "5. 换回 APK"
python3 - "$APK" "$WORK" "$OUT/uu-remote-unlimited-unsigned.apk" <<'PY'
import sys, zipfile, glob, os
src, work, dst = sys.argv[1], sys.argv[2], sys.argv[3]
repl = {}
for p in glob.glob(os.path.join(work, '*.new.dex')):
    name = os.path.basename(p)[:-len('.new.dex')] + '.dex'
    repl[name] = open(p, 'rb').read()
hit = []
with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, 'w') as zout:
    for item in zin.infolist():
        data = zin.read(item.filename)
        if item.filename in repl:
            data = repl[item.filename]; hit.append(item.filename)
        zi = zipfile.ZipInfo(item.filename, item.date_time)
        zi.compress_type = item.compress_type
        zi.external_attr = item.external_attr
        zi.internal_attr = item.internal_attr
        zi.create_system = item.create_system
        zout.writestr(zi, data)
print('   replaced:', ', '.join(hit) or '(none)')
PY

# ---------------------------------------------------------------- 6. 签名
info "6. 签名"
KS="${UU_KEYSTORE:-}"
if [ -n "$KS" ] && [ -f "$KS" ]; then
  ALIAS="${UU_KS_ALIAS:-uu}"; PASS="${UU_KS_PASS:-uu123456}"
  "$JAVA" -jar "$SIGNER" --apks "$OUT/uu-remote-unlimited-unsigned.apk" \
      --ks "$KS" --ksAlias "$ALIAS" --ksPass "$PASS" --ksKeyPass "$PASS" \
      --out "$OUT" --allowResign
else
  echo "   [!] 未提供 UU_KEYSTORE，使用随机 debug key（不能覆盖安装旧包）"
  "$JAVA" -jar "$SIGNER" --apks "$OUT/uu-remote-unlimited-unsigned.apk" --out "$OUT"
fi

# ---------------------------------------------------------------- 7. 结果
info "7. 产物"
ls -lh "$OUT"/*.apk
sha256sum "$OUT"/*.apk
