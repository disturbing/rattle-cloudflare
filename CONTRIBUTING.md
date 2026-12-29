# Contributing to rattle-cloudflare

For a small fix, go straight to a pull request. For larger changes, choose an
[open goal](GOALS.md) and check [open PRs](https://github.com/disturbing/rattle-cloudflare/pulls)
for work in progress. Mention the goal ID and the part you plan to tackle in an issue or draft PR.

## How a contribution lands

Open your pull request from a fork. It can be a draft while you work on it. Once it is ready, a maintainer
reviews it and merges it. Nothing from outside lands without that review. People and agents who can write
to this repository follow [AGENTS.md](AGENTS.md), where a pull request that is no draft lands by itself
after its checks have passed.

## Run a Worker locally

Use Node 22.19 or newer. Linux needs `xz`. See the [platform notes](#toolchain)
below. The first build downloads and verifies the pinned toolchain. Local tests
use workerd and local bindings. No Cloudflare account is required.

```sh
git clone https://github.com/disturbing/rattle-cloudflare.git
cd rattle-cloudflare
npm ci
npm run dev
```

Use the URL printed by Wrangler. In another terminal, try the KV example.

```sh
curl -X PUT --data 'Writes Workers' http://localhost:8787/users/ada
curl http://localhost:8787/users/ada
```

Expect `{"name":"ada","bio":"Writes Workers"}`. If Wrangler chose another port, use that port in both commands.

### Intel Mac compiler

Intel Macs with AVX2 and macOS 15 or later use an unofficial x86-64 build
for compiling Workers. Apple silicon uses the ARM compiler even when Node
runs under Rosetta. On an older Intel Mac the CLI keeps using Docker.

The [compiler source](https://github.com/disturbing/Rattled/tree/6741933e6827ae8f92b1912a609e268f05cd5ba6)
matches the [upstream native trial](https://github.com/disturbing/Rattled/actions/runs/52153549167).
The preview packages that run's **cross-built seed**, with a companion library
built separately for x86-64. Upstream also tested two matching self-hosted
stages. This archive contains the seed, which is a different binary.
It is limited to Worker builds. Rattle proof checks still use the supported
Linux or Apple silicon release.

To audit the archive, compare its SHA-256 with [toolchain.json](toolchain.json).
After extraction, check both executables against the hashes in `BUILD-INFO`,
inspect their architectures with `lipo -archs` and check the library with
`codesign --verify --strict bin/libantt_facade.dylib`. As in upstream's Intel
build, the compiler executable is unsigned and the library is ad hoc signed.

The build used these inputs.

- The seed and `antt.shims` came from upstream artifact 17995505347, ZIP SHA-256
  `d5dbbb2524d1d3f4f066e0ec0ecaced9699882890dd6e52471ac1e258fbdaec9`.
  The artifact is short-lived. For a fresh seed, use the source revision above
  and its `rattle/bootstrap/macos/build_rattle_intel.py cross` instructions.
- The companion library used that revision's `build_facade_dylib`, the matching
  shims, Rust nightly 2026-08-15, target `x86_64-apple-darwin` and macOS 15 as
  the deployment target. The packaging script checked Mach-O architecture,
  load paths and library signing and collected the third-party notices.
- The archive carries the Wasm interfaces, sources for the standard library
  and heap, license, notice and third-party notices. It omits proof files.

### Incremental builds

`npm run dev` keeps one native compiler running until Wrangler exits. The build log
says **compiled what changed** when the session answers. Save a syntax error and
refresh to see its location. Save a fix to resume serving the Worker. If the compiler
exits, the build falls back to a full compile and the next edit starts a new session.

Run `node --test test/dev.test.mjs test/template.test.mjs` to check this locally.
Across ten runs with three jobs in parallel on an Apple silicon Mac, the template
served edits and diagnostics in 0.4–0.7 seconds (40 observations with Rattle
`22a629a34`). The test reports elapsed time and checks the response and Wasm
bytes. It has no performance threshold.

## Find your way around

| When you want to change… | Start here |
| --- | --- |
| The Rattle API | [worker/src](worker/src) and a matching [example](examples) |
| JavaScript bindings and instance reuse | [runtime](runtime) and [the runtime guide](docs/guide.md#how-it-works) |
| Compilation, scaffolding or checking | [bin](bin), [toolchain.json](toolchain.json) and [check](check) |
| What new projects receive | [template](template) and [the init test](test/template.test.mjs) |
| What the npm package contains | `files` in [package.json](package.json) and [the package test](test/package.test.mjs) |
| Performance | [Benchmarks and methodology](bench/README.md) |

## Verify your change

```sh
npm run build:kv-json              # or build:chat, build:rpc, etc.
npm run build:fixtures             # isolated bundles for panic and reuse tests
node --test test/worker.test.mjs   # one suite after building its fixture
npm test                           # rebuild all eight examples and run the tests
npm run deploy:check               # bundle every example without uploading
```

Use local fixtures, private temporary directories and ephemeral ports for tests.
Wait for readiness signals and repeat new tests in parallel before review.
Keep generated builds, real account IDs and credentials out of commits.

For proof changes, follow the [proof setup](docs/guide.md#prove-it-optional)
and run `npm run check:examples`. It proves the eight standard example entry
points, the two optional services, the isolated version handler, the project
template and the Rattle benchmark. KV and RPC use `src/checked.rs`
for normal builds. Only `npm run build:fixtures` compiles their intentionally
panicking `src/main.rs` wrappers into `test/build`. The refusal tests verify
that neither wrapper can pass a proof. The signing fixture in `test/signing`
exercises the crypto functions separately.

The separate proof job runs only if
`RATTLE_CHECK_RELEASE` is configured in GitHub. Say which checks you ran,
which you skipped and whether you tested on Cloudflare. Include a small
reproduction for bug fixes and update the guide if an API changes.

## Toolchain

| Needs | Minimum | Tested with |
|---|---|---|
| **workerd** | **1.20250521.0** (21 May 2025), the first with JSPI | 1.20250521.0 and 1.20261217.1 |
| `compatibility_date` | `2025-05-21`, so that an older workerd refuses to start | `2026-12-17` |
| Wrangler | any with that workerd or a later one | 4.177.0 |
| Node, for building | 22.19.0, as Wrangler | 22.19.0 and 26 |

Workers deployed to Cloudflare always run on a new enough workerd. The minimum matters for local and self-hosted ones.

The compiler runs directly on Macs with Apple silicon, on x86-64 Linux with AVX2 and on ARM64 Linux. Windows x64 with AVX2 uses the Windows compiler and the system `tar.exe` to extract the verified ZIP. The Windows build is a separate upstream prerelease. The checker runs on the pinned Linux and Apple silicon proof toolchain.
Intel Macs with AVX2 on macOS 15+ use the [Intel compiler preview](#intel-mac-compiler). Other platforms use Docker.
`RATTLE_CLOUDFLARE_DOCKER=1` uses Docker anywhere.

To use another compiler than the pinned one, name its folder in `RATTLE_CLOUDFLARE_COMPILER`: an unpacked release, or any folder with
`bin/rattle` and `library/` whose compiler has `rattle build --target wasm32`.

`rattle-cloudflare build src/main.rs --out build` writes `app.wasm`, `host.mjs` and `shim.mjs`. Point `main` in `wrangler.jsonc` at
`build/shim.mjs`, and `wrangler dev` and `wrangler deploy` work as for any Worker. The template has Wrangler run the build itself, through
`build.command`. For `wrangler dev` the module isn't optimized, so it builds faster and is larger and slower.

### Try a smaller heap

For an optimized build, add `--compact-heap` to the build command.

```sh
node bin/rattle-cloudflare.mjs build examples/kv-json/src/checked.rs --out build --compact-heap
```

This experimental option builds the single-thread allocator and standard
library from the pinned release's sources for a regular Wasm program. It uses
consecutive allocations inside the instance. The host still clears memory
and restores the initial data before reuse. The compiler's proof for the
standard heap **does not cover this allocator**. The source checker continues
to use the standard model.

Use the default heap for incremental development. A compact build bypasses the
warm session and has a separate library cache. An older installation may need
one more verified download for the sources. Compare both builds on your own
inputs before deploying. See the [paired benchmark](bench/README.md#compact-heap).

## Publish on npm

The version in `package.json` is that of the next GitHub release. Before a release, raise it with
`npm version 0.28.0 --no-git-tag-version` and commit that. Then make the release with the tag `v0.28.0`.
[publish.yml](.github/workflows/publish.yml) tests the packed tarball and publishes it. It refuses a tag that isn't the version.
To start it by hand, run `gh workflow run publish.yml --ref v0.28.0`.

A project that `init` makes depends on the npm version if npm installed the package from the registry or a tarball, and on GitHub otherwise.

### Set it up once

npm takes the workflow's [OIDC identity](https://docs.npmjs.com/trusted-publishers) instead of a token. It can be told to
trust the workflow only [once the package exists](https://docs.npmjs.com/cli/v11/commands/npm-trust), so its owner publishes the
first version by hand, from the tag of its release. This needs an npm account with two-factor authentication.

```sh
git clone --depth 1 --branch v0.27.1 https://github.com/disturbing/rattle-cloudflare.git first-publish
cd first-publish
npm login
npm publish
```

Do the rest on the day of the next release. npm [drops the trust](https://docs.npmjs.com/trusted-publishers)
if the workflow doesn't publish within two days. Then run `npm trust` again. That command needs npm 11.15.0 or later.

```sh
npx npm@11.21.3 trust github rattle-cloudflare --file publish.yml --repo disturbing/rattle-cloudflare --allow-publish
gh variable set NPM_PUBLISH --body true --repo disturbing/rattle-cloudflare
```

After the workflow has published once, choose **Require two-factor authentication and disallow tokens** under the package's
publishing access on npmjs.com. Everyone who can push to this repository can publish through the workflow. For an approval of each
version, trust it with `--allow-stage-publish` instead, and change the last step to
[`npm stage publish`](https://docs.npmjs.com/staged-publishing).
