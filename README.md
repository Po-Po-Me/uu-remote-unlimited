# UU Remote Unlimited

Patch set for the **Netease UU Remote** Windows client (product code name
`GameViewer`). It removes the paid-entitlement gates that the client applies
locally to picture quality, frame rate, custom bitrate and the input feature set,
**including over a direct P2P connection** where no vendor relay is involved.

Everything is built in GitHub Actions from the official installer. No vendor binary
is stored in this repository.

---

## What it changes

The client decides "may this account use feature X?" through two small leaf
predicates. Every picture-quality, frame-rate, bitrate, restore, view-mode, relay
and input-feature path goes through them:

| File | Site | Original | Patched |
| --- | --- | --- | --- |
| `GameViewer.exe` | `member_tier_check` | `xor eax,eax; cmp ecx,4; sete al; ret` | `mov al,1; ret; nop x6` |
| `GameViewer.exe` | `membership_predicate` | tier lookup via vtable, returns the raw result | `mov al,1; ret; nop x4` |
| `GameViewerServer.exe` | `host_membership_predicate` | same predicate on the controlled side | `mov al,1; ret; nop x4` |

Both are **length preserving**. The window length never changes, so every branch,
call site, `.pdata` entry and relative offset in the image stays valid. Nothing
outside the window is modified; file size, section table, imports and relocations
are untouched.

What you get after patching:

* **Picture quality** — Original, True Colour, HDR and unlimited resolution are
  selectable and stay applied. No "device performance limited" downgrade, no
  membership prompt.
* **Frame rate** — 90 / 120 / 144 fps and above are accepted, in both the direct
  P2P path and the relay path.
* **Bitrate** — the custom bitrate ceiling is no longer resolved against a
  membership limit.
* **Input** — keyboard, mouse, smart mouse, game mouse, key mapping, gamepad,
  mini window and multi-screen stay enabled in every mode.
* **Unchanged** — sign-in, device list, connect / disconnect, file transfer,
  port mapping, privacy screen, microphone, remote wake.

---

## Install

Requirements: Windows 10/11, UU Remote installed, Node.js 18+ (only used to run
the local patch script).

```powershell
# 1. Quit UU Remote completely (including the tray icon)
# 2. Download the release zip and extract it anywhere
# 3. Run in an elevated PowerShell inside the extracted folder
powershell -ExecutionPolicy Bypass -File .\scripts\patch.ps1
```

The script auto-detects the install directory from the registry and falls back to
the default paths. Override it explicitly when needed:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\patch.ps1 -InstallDir "D:\Netease\GameViewer"
powershell -ExecutionPolicy Bypass -File .\scripts\patch.ps1 -DryRun
```

## Restore

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\patch.ps1 -Restore
```

Restore copies `<file>.uu-original` back and verifies the SHA-256 against the
manifest. A clean restore is byte-identical to the official build. Uninstalling and
reinstalling UU Remote also reverts everything.

---

## Verify it worked

| Check | Expected |
| --- | --- |
| Quality menu | Original / True Colour / HDR selectable, no member prompt |
| Frame rate menu | 144 fps selectable; value survives a reconnect |
| Custom bitrate | can be raised past the free-tier ceiling |
| Input | key mapping, gamepad, smart mouse, mini window enabled in every mode |
| Regression | sign-in, device list, connect, file transfer, port mapping still work |

## Guarantees and limits

* Only the files listed in `patches/uu-remote-<version>.json` inside the chosen
  install directory are touched. No registry writes, no services, no drivers, no
  hosts/firewall changes, no traffic redirection, no account or network protocol
  modification.
* The local client gate is what is removed. Anything the server enforces
  independently (for example global-node routing, which needs a server-side node
  assignment) is unaffected and stays as it is.
* Patches are version-pinned by SHA-256. A different build is refused instead of
  being force-patched with stale offsets. Run the workflow for your build.

## Build it yourself

```
Actions -> build -> Run workflow
  version       : 4.49.0.6162   (or your build)
  installer_url : blank          (resolved from the Netease release API)
```

The job downloads the official installer, extracts it, re-locates every patch site
by byte signature plus log-string evidence, verifies the manifest, runs an
apply -> verify -> restore round trip on a scratch copy, and uploads
`uu-remote-unlimited-<version>.zip`.

Locally:

```bash
node scripts/locate.mjs --bin-dir "<extracted payload>" --version 4.49.0.6162 --out patches/uu-remote-4.49.0.6162.json
node scripts/verify.mjs --manifest patches/uu-remote-4.49.0.6162.json --dir "<install dir>"
```

## Layout

```
scripts/locate.mjs    signature + anchor locator, emits the manifest
scripts/verify.mjs    manifest vs binary, plain or patched
scripts/apply.mjs     apply / restore / dry-run with backups and hash checks
scripts/patch.ps1     Windows entry point, auto-detects the install directory
patches/              one manifest per audited build
docs/                 reverse-engineering record and upstream maintenance guide
tests/                unit tests for the locator and the patcher
```

## License

CC0-1.0. No vendor binary, installer or extracted payload is redistributed here.
Use it on software you own a licence for.
