# Reverse-engineering record — UU Remote 4.49.0.6162

Addresses and bytes must not be reused for another UU release without a new audit.
The locator refuses unknown builds by SHA-256 on purpose.

## Audited binaries

```text
installer  UURemote_Setup_4.49.0.6162_1126083648_gwqd.exe   99,500,288 bytes
           https://api.nrd.nie.163.com/api/v1/release/dl/1?channel=gwqd

GameViewer.exe        sha256 118c2055dbb5f88dc350a119467e66b956265dda5e462532763f61bb958f03c7
GameViewerServer.exe  sha256 676f28fa7cbd8b2b916e05ae03b1d1cff91bab23a14ab172c37225a79b51ea7d
```

The installer is an NSIS self-extracting archive. The payload lands in a `$_NN_`
staging folder and contains `GameViewer.exe` (controller UI, Qt + C++),
`GameViewerServer.exe` (streaming server), `streamer.dll` (WebRTC transport),
`GameViewerHealthd.exe`, `gvinput.sys` and the Qt runtime.

## Method

1. `strings -a -t x` over the payload to build a string -> file-offset index.
2. Locate the telemetry vocabulary written next to every gate:

   ```text
   video_quality_update  result=blocked reason=entitlement quality=
   video_quality_change  result=blocked reason=entitlement quality=
   frame_rate_change     result=blocked reason=entitlement fps=
   frame_rate_change     result=entitlement_allowed fps=
   video_quality_restore result=degraded reason=entitlement requested=
   frame_rate_restore    result=adjusted reason=entitlement requested=
   view_mode_state       result=blocked reason=entitlement source=
   custom_bitrate_limit  result=resolved effective_limit_mbps=
   relay_change          result=disable_without_entitlement_check
   true_color_change     result=disable_without_entitlement_check
   hdr_change            result=disable_without_entitlement_check
   smart_mouse_switch    result=allowed reason=entitlement_control_removed
   mini_window_toggle    result=allowed reason=entitlement_control_removed
   ```

3. Map each literal VA back to code: scan `.text` for `lea/mov reg,[rip+disp32]`
   whose target equals the literal VA. Beware: a `value >>> 0` truncation on a
   0x14xxxxxxxx VA silently yields zero references. Use 64-bit arithmetic.
4. Resolve the enclosing function from `.pdata` (begin/end RVA pairs) and
   disassemble that range with Capstone in 64-bit mode.
5. Follow the calls to the shared predicates.

## Gate anatomy

```asm
  call  <predicate>            ; eax = does this account hold the entitlement?
  test  al, al
  jne   <allowed path>
  ; fall-through = blocked path: logs the anchor string and restores the
  ;                 free-tier profile
```

Example, `video_quality_change` (`GameViewer.exe+0xc9b480`):

```asm
140c9b4cf  call 0x140055623          ; jmp thunk -> membership_predicate
140c9b4d4  test al, al
140c9b4d6  jne  0x140c9b567          ; allowed
140c9b57e  ...                       ; blocked path, logs the anchor
```

That pattern repeats across the controller (8 call sites) and the host side, for
quality, fps, bitrate, restore, view-mode, relay, true colour, HDR and the input
switches. Patching 13+ individual branches is fragile and also hits the
log-emission guards, which sit in the same basic blocks.

## The two predicates

### member_tier_check — GameViewer.exe+0xcc7e40 (file offset 0xcd7240)

```asm
140cd7e40  33 c0           xor eax, eax
140cd7e42  83 f9 04        cmp ecx, 4
140cd7e45  0f 94 c0        sete al
140cd7e48  c3              ret
```

The argument is `[this + 0x8c8]`, the account tier field; true only for tier 4.
15 call sites, reached from every quality, bitrate and restore path — for
example `custom_bitrate_limit` (`0x140cd1600`) loads `[rcx+0x8c8]` and calls it
before resolving the Mbps ceiling.

Signature `33c083f9040f94c0c3` occurs exactly once in `.text`.

### membership_predicate — GameViewer.exe+0x1d927a0 (file offset 0x1d91ba0)

```asm
141d927a0  48 83 ec 28     sub  rsp, 0x28
141d927a4  48 8b 09        mov  rcx, [rcx]
141d927a7  48 85 c9        test rcx, rcx
141d927aa  74 11           je   141d927bd
141d927ac  48 8b 01        mov  rax, [rcx]
141d927af  ff 50 08        call [rax+8]        ; virtual IsMember()
141d927b2  84 c0           test al, al
141d927b4  74 07           je   141d927bd
141d927b6  b0 01           mov  al, 1
141d927b8  48 83 c4 28     add  rsp, 0x28
141d927bc  c3              ret
141d927bd  32 c0           xor  al, al
```

28 call sites, all through the jmp thunk at `0x140055623`. This is the predicate the
frame-rate path branches on directly (`0x140c9ad39` inside `frame_rate_change`).

Signature `4883ec28488b094885c97411488b01ff500884c07407b001` occurs exactly once
in `.text`.

### Host side

`GameViewerServer.exe` contains the same predicate byte-for-byte (VA
`0x140db7060`, file offset `0xdb6460`). `GameViewerHealthd.exe` does not
contain it and is left untouched.

## Patch

```text
member_tier_check         33c083f9040f94c0c3          -> b001c3 90 90 90 90 90 90
membership_predicate      4883ec28488b09...           -> b001c3 90 90 90 90
host_membership_predicate 4883ec28488b09...           -> b001c3 90 90 90 90
```

`mov al,1; ret` answers yes and returns immediately; the remaining bytes of the
window become unreachable NOPs. Window length is unchanged, so no branch
displacement, `.pdata` entry or call site moves.

## Explicitly rejected

* **Patching the individual gate branches.** The log guards share the basic block;
  the `jne` targets the *allowed* block, so a careless NOP kills the feature
  instead of liberating it.
* **Rewriting the `/api/v1/member/entitlements` response.** It is protobuf
  (`gv_pb.UserEntitlementSyncResponse`) and both ends validate the session;
  rewriting it desynchronises the connection instead of unlocking features.
* **Touching `streamer.dll` or `gvinput.sys`.** The transport and the input driver
  do not take part in the entitlement decision; changing them risks breaking
  capture, encoding or injection for zero gain.
