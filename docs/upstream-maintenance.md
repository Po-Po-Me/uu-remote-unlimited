# Upstream maintenance

When Netease ships a new build the offsets change. Do not guess them.

1. Run the build workflow with the new version input.
2. If the locator fails it names the broken condition:

   | Message | Meaning | Action |
   | --- | --- | --- |
   | signature must occur exactly once | predicate missing or duplicated | re-audit the predicate |
   | anchor missing | telemetry vocabulary changed | find the new log strings |
   | no anchor evidence | literal exists but nothing references it | pick a live anchor |
   | window mismatch | signature matched but the window is short | re-audit |

3. Re-audit following docs/reverse-engineering.md: string index -> RIP-relative
   xref -> .pdata function -> Capstone disassembly -> new signature.
4. Add the new signature to SITES in scripts/locate.mjs only after confirming it
   is unique in .text and the patched form is length preserving.
5. Commit the new manifest. Keep the old one; manifests are version pinned.

A draft failure (--allow-draft) writes a status: draft report that apply.mjs
refuses to apply. Never ship a draft.
