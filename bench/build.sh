#!/bin/bash
# Builds the Worker in every language, and bundles each into bench/LANGUAGE/dist exactly as `wrangler deploy` would upload it.
# Needs worker-build 0.9.0 (cargo install worker-build@0.9.0 --locked), Go 1.26, TinyGo 0.45.0 and uv. Give names to build only those.
set -euo pipefail
cd "$(dirname "$0")"
bin=$PWD/../node_modules/.bin
compact=''
if [[ ${1:-} == --compact-heap ]]; then compact=1; shift; fi
export WASMOPT=$bin/wasm-opt WRANGLER_SEND_METRICS=false CI=1
for language in "${@:-javascript rattle rust go python}"; do for name in $language; do
  case $name in
    rattle) node ../bin/rattle-cloudflare.mjs build rattle/src/main.rs --out rattle/build ${compact:+--compact-heap} ;;
    rust) (cd rust && worker-build --release) ;;
    go) (cd go && go run github.com/syumai/workers-go/cmd/workers-assets-gen@v0.36.0 -mode=tinygo -o build &&
      tinygo build -o build/app.wasm -target wasm -no-debug -opt 2 .) ;;
    python) (cd python && uvx --from workers-py==1.17.10 pywrangler sync) ;;
  esac
  rm -rf "$name/dist"
  (cd "$name" && "$bin/wrangler" deploy --dry-run --outdir dist)
done; done
