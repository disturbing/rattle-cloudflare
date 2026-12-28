# What would a verified Worker need?

The [source checker](guide.md#what-the-verdict-covers) verifies Rattle handlers.
There is no verdict for the bytes we deploy. The missing link starts at the compiler
and continues through our packaging steps and the JavaScript host.

## Reuse existing work

These are upstream reports reviewed on 28 December 2026. This repository does
not rebuild their proofs.

| Project | What we can reuse | Boundary |
| --- | --- | --- |
| [VerifiedWasm](https://github.com/MuncleUscles/verified-wasm) | The [24 December ledger](https://github.com/MuncleUscles/verified-wasm/blob/81915d6cada40ec52e576425bae9738d278b320c/live-state.json) records 180 of 180 component contracts proved and zero open stubs. The original seed had four. | Its [interpreter and x86 JIT](https://github.com/MuncleUscles/verified-wasm/tree/32ab2f996427a5aa29f88ef89ed83ae25d0d59f8) target a subset. For instance, [the control-flow submission](https://github.com/MuncleUscles/verified-wasm/pull/229) covers typing for indirect calls and uses the frozen branch semantics for jump tables. That count says nothing about V8 running our Worker. |
| [by77er/rattle-wasm](https://github.com/by77er/rattle-wasm) | Rattled [already imported](https://github.com/disturbing/Rattled/pull/37) this AnTT backend. Its theorems relate the compiler’s intermediate representation to a Wasm module under a [host contract](https://github.com/disturbing/Rattled/tree/ea2cf310a6649fd3d7d3380a56c0118612d5c0e1/rattle/compiler/backend/wasm#what-is-trusted). | Rattled’s production generator still needs a whole-program agreement proof. The [inventory](https://github.com/disturbing/Rattled/blob/ea2cf310a6649fd3d7d3380a56c0118612d5c0e1/rattle/compiler/backend/wasm/PROOF.md) lists encoder, helpers, word operations and instruction selection as proved. The [draft plan](https://github.com/disturbing/Rattled/pull/157) describes the remaining steps. |
| [WasmCert-Coq](https://github.com/WasmCert/WasmCert-Coq) and [rattle-wasm-runtime](https://github.com/saggl/rattle-wasm-runtime/tree/f4b51ebe9466ab0d82b8b9fa425eeacd2bbbc60b#what-the-proofs-cover) | Independent specifications for checking assumptions about module decoding and typing. | Using a theorem here would require matching the supported instructions and connecting those definitions to Rattled’s semantics. |

## Path to a stronger claim

1. **Use the upstream compiler verdict when available.** Pin a release that checks
   our actual entry points and emits a proved module. Today [the build](../bin/compile.sh)
   requests `--unproved --target wasm32`. The source checker uses the x86-64 model.
   Its conclusions do not automatically transfer to the Wasm library or compact heap.
2. **Track which bytes the verdict covers.** Retain a digest of the compiler output
   alongside the final `app.wasm`. The [packager](../bin/rattle-cloudflare.mjs) can strip
   exports, run Binaryen `wasm-opt -O3`, and add state or metadata. Evaluate
   [by77er’s proved optimizer](https://github.com/by77er/rattle-wasm/commit/c479a773031bb6528b3de25ff25c52c54d4ea2e8)
   before writing another. For each transformation, establish preservation or omit
   it from the verified build. Even `--no-optimize` still uses the unproved backend.
3. **Specify the host.** Relate [host.mjs](../runtime/host.mjs) to the exact upstream
   contract for memory, termination and system calls. Include descriptor 3, JSPI
   suspension and resumption, zeroed pages, data restoration and globals on reuse.
   Document which parts of workerd, V8 and Cloudflare remain trusted.
4. **State application invariants separately.** For example, define which Workflow
   effects may repeat and when a failed order must release a hold. Prove the state
   transitions over modeled service replies. Keep [integration tests](testing.md)
   for actual delivery, durable state and failure behavior.

The [paired Wasm test](../test/pool/optimizer/storage.test.mjs) intercepts D1 calls from
both builds. It checks the SQL parameters and HTTP replies across a rejected promise
and a successful retry. This exercises the packager and host on one sequence.
It cannot establish semantic equivalence for all programs.
