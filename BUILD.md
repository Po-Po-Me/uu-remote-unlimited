# UU远程 Android 去限制 —— 构建说明

改个版本号跑一次就出包，不用再手工逆向。

## 一键出包

```
仓库 → Actions → 左侧 build-android → Run workflow
  apk_url : 留空用默认渠道；换版本时填新的下载地址
  version : 仅用于产物命名
```

跑完在运行页面底部 **Artifacts** 下载 `uu-remote-android-<run号>`。

## 仓库结构

```
android-patch.sh              主脚本：解包 → 反编译 → 打补丁 → 回编译 → 签名
patch_android.py              补丁核心：7 个站点，锚点定位
keystore.b64                  固定签名密钥（base64），保证可覆盖安装
.github/workflows/android-build.yml
```

## 七处补丁（全部锚点定位）

| # | 位置 | 锚点 | 作用 |
|---|---|---|---|
| 1 | `K8/f.invokeSuspend` | 非官方提示资源 id + cond/goto 标签 | 短路"非官方版本"弹窗与登出 |
| 2 | `Z4/a.w()` | 方法签名 `w(Map,Lvb/F,Lvb/s,J)Lvb/v;` | 权益查询返回 `vb/N` + MEMBERSHIP |
| 3 | `Z4/a.z()` | 方法签名 `z(ILjava/util/ArrayList;)Z` | 取值白名单直接 true |
| 4 | `Re/b.b()` | 方法签名 `b(La9/q;ZLOe/a;LOe/a;LF0/q;I)V` | 试用弹窗短路 |
| 5 | `vb/s.<clinit>` | `LIMITED_FREE` + `sput-object ... a:Lr8/e;` | FREE/LIMITED_FREE 指向 MEMBERSHIP |
| 6 | `Z4/b.a0()` | 方法签名 `a0(LN8/b;)I` | 自动画质 → 原画(4) |
| 7 | `X9/X.y()` | 方法签名 `y(LX9/X;ZLvb/v;)I` | 自定义码率上限 → 1024 |

## 为什么用 vb/N 而不是 vb/A

这是踩了十几次坑才定位到的：

```smali
instance-of v5, v4, Lvb/N
if-eqz v5, :cond_42      ← 画质列表只收 vb/N
```

`vb/A` 是布尔型权益（能不能用某个功能），`vb/N` 是数值型权益（能用哪些档位）。
帧率走布尔判断所以 `vb/A` 就够；画质走档位列表，必须返回 `vb/N`，否则列表恒空、点原画必跳会员页。

## 版本升级怎么办

1. 改 `apk_url` 指向新 APK
2. 跑一次，看补丁阶段的状态表

三种结果：

- **全 OK / SKIP** → 直接可用
- **某处 FAIL: 找不到类** → 混淆名重排了，锚点方法签名还在，脚本会自动全量搜
- **某处 FAIL: 无 xxx() 方法** → 这个方法被重构了，需要重新定位。日志里有期望值，把对应方法的 smali 贴出来即可

## 签名

`keystore.b64` 是固定 debug key（`CN=UU Debug`，证书指纹 `96:A5:EA:9D:…`）。
所有构建产物签名一致，可以直接覆盖安装，不需要卸载。

想换自己的 key：Settings → Secrets → 新建 `UU_KEYSTORE_B64`（base64 编码的 keystore），
`UU_KS_PASS`、`UU_KS_ALIAS` 可选。secret 优先级高于仓库文件。

## 已知边界

- **实际帧率/码率由被控端决定**，客户端只负责"请求能发出去"
- 服务端若在协商时砍档位，客户端改不动
- 这套补丁只对 `4.49.0` 验证过，新版本需要跑一次看锚点
