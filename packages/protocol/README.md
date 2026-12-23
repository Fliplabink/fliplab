# @infer/protocol

Encodings shared by contracts, services, SDKs and the web app. `SPEC.md` is normative. Works in browsers.

- `src/` TypeScript, `ref/` independent Python reference, `kats/` known-answer files written by the reference.
- `pnpm --filter @infer/protocol gen:abis` rewrites `src/abis.generated.ts` from Foundry artifacts (`forge build` first).
- `python packages/protocol/ref/generate.py --check` proves the committed files are current.

## Notes that complete SPEC.md

- **Wire form.** Canonical JSON has no floats, while chat requests do (`temperature: 0.7`). Senders pass requests through
  `toWire` (`to_wire` in Python): numbers that are not integers become decimal strings. The signed and hashed object is
  exactly the object sent. Receivers accept a number or a decimal string.
- **Turn request.** `turnRequest(request)` (`turn_request`) maps an OpenAI chat request to the section 7 object. Missing
  `max_tokens`, `seed` and `temperature` become 1024, 0 and "0". A message with tool calls, a tool call id, a name or
  non-text parts stores the canonical JSON text of the message without `role` as its `content`.
- **Response tokens.** A buyer can only recompute `responseHash` when it knows the output token ids. Miners return the
  canonical section 7 objects as `infer.request` and `infer.response` (which has `tokens`) next to the fields listed in SPEC
  section 13. The SDK refuses to sign a turn without the token ids unless the caller turns that check off.
- **Cooperative close.** `ChannelClose` names the amount, so both sides signed the same payment and the contract settles at
  once, whoever submits.
