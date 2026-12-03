#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
patch_android.py — UU远程 Android 补丁核心（锚点驱动）

每个补丁站点 = 一个类 + 一个锚点。定位顺序：
  1. 先按混淆后的类路径找（smali-app/<dex>/Z4/a.smali）
  2. 找不到就按"特征方法签名"在该 dex 内全量搜（版本升级导致类名重排时兜底）

状态：
  OK   应用成功
  SKIP 已经打过（幂等）
  FAIL 锚点未命中 —— 打印期望/实际，退出码 1

补丁清单（按依赖顺序）：
  1. K8/f      签名校验弹窗短路（非官方版本）
  2. Z4/a.w    权益查询返回 vb/N + MEMBERSHIP
  3. Z4/a.z    取值白名单直接 true
  4. Re/b      试用弹窗短路
  5. vb/s      枚举统一 FREE/LIMITED_FREE -> MEMBERSHIP
  6. Z4/b.a0   自动画质 -> 原画(4)
  7. X9/X.y    自定义码率上限 -> 1024
"""

from __future__ import annotations
import sys
import pathlib

ROOT = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else pathlib.Path("smali-app")
if not ROOT.is_dir():
    print(f"[x] 目录不存在: {ROOT}")
    sys.exit(1)

results: list[tuple[str, str, str]] = []   # (id, status, detail)


def dex_dirs() -> list[pathlib.Path]:
    return sorted(p for p in ROOT.iterdir() if p.is_dir())


def locate(class_rel: str, sig_hint: str) -> pathlib.Path | None:
    """先按路径找，找不到按方法签名全量搜。"""
    for d in dex_dirs():
        p = d / class_rel
        if p.exists():
            return p
    for d in dex_dirs():
        for f in d.rglob("*.smali"):
            try:
                if sig_hint in f.read_text(errors="ignore"):
                    return f
            except OSError:
                continue
    return None


def record(sid: str, status: str, detail: str = ""):
    results.append((sid, status, detail))
    color = {"OK": "\033[1;32m", "SKIP": "\033[1;35m", "FAIL": "\033[1;31m"}[status]
    print(f"   {color}[{status}]\033[0m {sid}" + (f"  — {detail}" if detail else ""))


# ============================================================ 1. K8/f 签名校验
# 锚点：方法 invokeSuspend 里紧跟 :cond_XXX / :goto_XXX 之后的 if-nez，
#       该分支后面就是"非官方版本"弹窗 + 登出 + 跳登录页。
def patch_k8f():
    sid = "K8/f 签名校验短路"
    p = locate("K8/f.smali", "KoinApplication has not been started")
    if p is None:
        record(sid, "FAIL", "找不到类（锚点: KoinApplication has not been started）")
        return
    s = p.read_text()
    if "# UUPATCH:signature" in s:
        record(sid, "SKIP", f"{p.name} 已打补丁")
        return

    import re
    # 用"非官方版本"字符串资源 id 定位弹窗分支（id 会变，所以再用 return-object 兜底）
    anchor_idx = s.find("0x7f14059e")
    if anchor_idx < 0:
        m_id = re.search(r"const p\d, (0x7f[0-9a-f]{6})", s)
        anchor_idx = m_id.start() if m_id else -1
    if anchor_idx < 0:
        record(sid, "FAIL", f"{p.name} 找不到非官方提示的资源 id 引用")
        return

    # 往上找最近的 :cond_/goto_ 成对标签
    head = s[:anchor_idx]
    m = None
    for mm in re.finditer(r"(:cond_[0-9a-f]+)\n    (:goto_[0-9a-f]+)\n", head):
        m = mm
    if m is None:
        record(sid, "FAIL", f"{p.name} 弹窗分支前没有 cond/goto 标签")
        return

    # 方法末尾的 return 目标：:goto_x 紧跟 return-object
    m2 = re.search(r"(:(?:cond|goto)_[0-9a-f]+)\n    :(?:goto|cond)_[0-9a-f]+\n    return-object", s)
    if not m2:
        record(sid, "FAIL", f"{p.name} 找不到 return-object 目标标签")
        return
    target = m2.group(1)

    inject = f"    # UUPATCH:signature\n    goto {target}\n\n"
    s = s[:m.end()] + inject + s[m.end():]
    p.write_text(s)
    record(sid, "OK", f"{p.name} 已在 {m.group(1)} 入口跳到 {target}")


# ============================================================ 2. Z4/a.w 权益查询
W_SIG = ".method public static final w(Ljava/util/Map;Lvb/F;Lvb/s;J)Lvb/v;"
W_BODY = """
    # UUPATCH:entitlement
    new-instance v0, Lvb/N;

    const/4 v1, 0x0

    const/4 v2, 0x0

    sget-object v3, Lvb/s;->c:Lvb/s;

    const/4 v4, 0x0

    invoke-direct {v0, v1, v2, v3, v4}, Lvb/N;-><init>(Ljava/lang/Long;Ljava/lang/Long;Lvb/s;Ljava/util/ArrayList;)V

    return-object v0
"""


def patch_entitlement():
    sid = "Z4/a.w 权益查询 -> vb/N(MEMBERSHIP)"
    p = locate("Z4/a.smali", W_SIG)
    if p is None:
        record(sid, "FAIL", f"找不到类（锚点: {W_SIG[:60]}…）")
        return
    s = p.read_text()
    if "# UUPATCH:entitlement" in s:
        record(sid, "SKIP", f"{p.name} 已打补丁")
        return
    i = s.find(W_SIG)
    if i < 0:
        record(sid, "FAIL", f"{p.name} 无 {W_SIG}")
        return
    j = s.index(".registers", i)
    k = s.index("\n", j) + 1
    s = s[:k] + W_BODY + s[k:]
    p.write_text(s)
    record(sid, "OK", f"{p.name}")


# ============================================================ 3. Z4/a.z 白名单
Z_SIG = ".method public static final z(ILjava/util/ArrayList;)Z"


def patch_whitelist():
    sid = "Z4/a.z 取值白名单 -> true"
    p = locate("Z4/a.smali", W_SIG)
    if p is None:
        record(sid, "FAIL", "找不到 Z4/a")
        return
    s = p.read_text()
    if "# UUPATCH:whitelist" in s:
        record(sid, "SKIP", f"{p.name} 已打补丁")
        return
    i = s.find(Z_SIG)
    if i < 0:
        # 兼容签名变化
        import re
        m = re.search(r"\.method public static final z\(I[^)]*\)Z\n", s)
        if not m:
            record(sid, "FAIL", f"{p.name} 无 z() 方法")
            return
        i = m.start()
        sig = m.group(0)
    else:
        sig = Z_SIG + "\n"
    j = s.index(".registers", i)
    k = s.index("\n", j) + 1
    body = "\n    # UUPATCH:whitelist\n    const/4 v0, 0x1\n\n    return v0\n"
    s = s[:k] + body + s[k:]
    p.write_text(s)
    record(sid, "OK", f"{p.name}")


# ============================================================ 4. Re/b 试用弹窗
B_SIG = ".method public static final b(La9/q;ZLOe/a;LOe/a;LF0/q;I)V"


def patch_trial_dialog():
    sid = "Re/b 试用弹窗短路"
    p = locate("Re/b.smali", '"免费领取%d天 VIP"')
    if p is None:
        p = locate("Re/b.smali", B_SIG)
    if p is None:
        record(sid, "FAIL", "找不到类（锚点: 免费领取%d天 VIP）")
        return
    s = p.read_text()
    if "# UUPATCH:trial" in s:
        record(sid, "SKIP", f"{p.name} 已打补丁")
        return
    i = s.find(B_SIG)
    if i < 0:
        import re
        m = re.search(r"\.method public static final b\(La9/q;[^)]*\)V\n", s)
        if not m:
            record(sid, "FAIL", f"{p.name} 无 b() 方法")
            return
        i = m.start()
    j = s.index(".registers", i)
    k = s.index("\n", j) + 1
    s = s[:k] + "\n    # UUPATCH:trial\n    return-void\n" + s[k:]
    p.write_text(s)
    record(sid, "OK", f"{p.name}")


# ============================================================ 5. vb/s 枚举统一
def patch_enum():
    sid = "vb/s 枚举统一 -> MEMBERSHIP"
    p = locate("vb/s.smali", '"LIMITED_FREE"')
    if p is None:
        record(sid, "FAIL", "找不到类（锚点: LIMITED_FREE）")
        return
    s = p.read_text()
    if "# UUPATCH:enum" in s:
        record(sid, "SKIP", f"{p.name} 已打补丁")
        return
    anchor = "    sput-object v0, Lvb/s;->a:Lr8/e;"
    if anchor not in s:
        record(sid, "FAIL", f"{p.name} 无 clinit 尾部锚点")
        return
    inject = (anchor + "\n\n    # UUPATCH:enum\n"
              "    sget-object v0, Lvb/s;->c:Lvb/s;\n\n"
              "    sput-object v0, Lvb/s;->b:Lvb/s;\n\n"
              "    sput-object v0, Lvb/s;->d:Lvb/s;\n")
    s = s.replace(anchor, inject, 1)
    p.write_text(s)
    record(sid, "OK", f"{p.name}")


# ============================================================ 6. Z4/b.a0 自动->原画
def patch_auto_quality():
    sid = "Z4/b.a0 自动画质 -> 原画"
    p = locate("Z4/b.smali", ".method public static final a0(LN8/b;)I")
    if p is None:
        record(sid, "FAIL", "找不到类（锚点: a0(N8/b)I）")
        return
    s = p.read_text()
    if "# UUPATCH:autoquality" in s:
        record(sid, "SKIP", f"{p.name} 已打补丁")
        return
    # 自动分支: 最后一个 :cond_xx 里 return v0（v0 == 5）
    import re
    m = re.search(r"(:cond_[0-9a-f]+)\n    sget-object p0, Lcc/j7;->b:Lw5/a;\n\n(    \.line \d+\n    \.line \d+\n)?    return v0\n", s)
    if not m:
        record(sid, "FAIL", f"{p.name} 未找到自动档返回分支")
        return
    block = m.group(0)
    newblock = block.replace("    return v0\n", "    # UUPATCH:autoquality\n    const/4 v0, 0x4\n\n    return v0\n", 1)
    s = s.replace(block, newblock, 1)
    p.write_text(s)
    record(sid, "OK", f"{p.name}")


# ============================================================ 7. X9/X.y 码率上限
Y_SIG = ".method public static final y(LX9/X;ZLvb/v;)I"


def patch_bitrate():
    sid = "X9/X.y 码率上限 -> 1024"
    p = locate("X9/X.smali", Y_SIG)
    if p is None:
        record(sid, "FAIL", f"找不到类（锚点: {Y_SIG[:50]}…）")
        return
    s = p.read_text()
    if "# UUPATCH:bitrate" in s:
        record(sid, "SKIP", f"{p.name} 已打补丁")
        return
    i = s.find(Y_SIG)
    if i < 0:
        record(sid, "FAIL", f"{p.name} 无 y() 方法")
        return
    j = s.index(".registers", i)
    k = s.index("\n", j) + 1
    body = "\n    # UUPATCH:bitrate\n    const/16 p0, 0x400\n\n    return p0\n"
    s = s[:k] + body + s[k:]
    p.write_text(s)
    record(sid, "OK", f"{p.name}")


# ============================================================ 8. 强制更新标志
def patch_force_update():
    sid = "gd/n 强制更新标志 -> false"
    p = locate("gd/n.smali", "com.remote.upgrade.api.model.ForceUpdateInfo")
    if p is None:
        record(sid, "FAIL", "找不到类（锚点: ForceUpdateInfo）")
        return
    s = p.read_text()
    if "# UUPATCH:forceupdate" in s:
        record(sid, "SKIP", f"{p.name} 已打补丁")
        return
    # 锚点：唯一一条把 p7 写进 f:Z 的指令（另一条分支写的是常量 0）
    target = "    iput-boolean p7, p0, Lgd/n;->f:Z\n"
    if s.count(target) != 1:
        record(sid, "FAIL", f"{p.name} 锚点出现 {s.count(target)} 次")
        return
    s = s.replace(target, "    # UUPATCH:forceupdate\n    const/4 p7, 0x0\n\n" + target, 1)
    p.write_text(s)
    record(sid, "OK", f"{p.name}")


# ============================================================ 执行
print("   补丁清单:")
for fn in (patch_k8f, patch_entitlement, patch_whitelist,
           patch_trial_dialog, patch_enum, patch_auto_quality, patch_bitrate,
           patch_force_update):
    try:
        fn()
    except Exception as e:
        record(getattr(fn, "__name__", "?"), "FAIL", f"异常: {e}")

print()
ok_n = sum(1 for _, s, _ in results if s in ("OK", "SKIP"))
fail_n = sum(1 for _, s, _ in results if s == "FAIL")
print(f"   汇总: {ok_n} 处可用 / {fail_n} 处失败（共 {len(results)} 项）")

if fail_n:
    print()
    print("   FAIL 项说明该版本结构变了，需要重新定位锚点。")
    print("   把上面 FAIL 的行连同方法体发回来即可。")
    sys.exit(1)
