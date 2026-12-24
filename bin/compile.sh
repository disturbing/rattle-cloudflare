#!/bin/bash
# compile.sh TOOLCHAIN WORKER_CRATE APP_ROOT OUT STACK_BYTES COMPILED LEVEL: Rattle source to OUT/raw.wasm. For x86-64
# Linux with AVX2, and for macOS on Apple silicon. COMPILED has the compiled worker crate, or is empty and gets it.
# This is the only file that knows which WebAssembly backend is used.
set -euo pipefail
tools=$1 worker=$2 app=$3 out=$4 stack=$5 compiled=$6 level=$7

# A release of our own compiler, which has the backend in it. It keeps the compiled library in COMPILED.
if [ -d "$tools/library" ]; then
  names=core,os,access,global,alloc,heap,std crates=() below=
  for crate in core os access global alloc heap std; do
    crates+=("$crate=$tools/library/$crate/src/lib.rt$below"); below+=,$crate
  done
  words=(); if [ -n "$level" ]; then words+=("$level"); fi
  RATTLE_CACHE=$compiled/library exec "$tools/bin/rattle" build --unproved --target wasm32 ${words[@]+"${words[@]}"} \
    --library-crates $names --crate-name app --output "$out/raw.wasm" \
    "${crates[@]}" "worker=$worker$below" "app=$app$below,worker"
fi

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
library=(core os access global alloc heap std)
options=(--library-crates core,os,access,heap,global,alloc,std)
if [ -d "$tools/mac" ]; then
  rattle=$tools/mac/upstream/bin/rattle backend=$tools/mac/rattle-wasm-v0.1.0-arm64-macos
  # MIR for WebAssembly is that of x86-64 Linux, whatever compiles it.
  options+=(--target x86_64-linux)
else
  rattle=$tools/rattle backend=$tools/backend
fi
for crate in "${library[@]}"; do
  if [ -d "$tools/mac" ]; then
    interface=$tools/mac/upstream/lib/$crate
  else
    interface=$tools/interfaces/toolchain/root/bazel-out/k8-fastbuild/bin/library/$crate/$crate
  fi
  options+=(--interface "$interface.rti" --codegen-interface "$interface.rtc")
done
if [ ! -e "$compiled/worker.rtm" ]; then
  for step in interface codegen-interface mir; do
    "$rattle" "$step" --crate-name worker --output "$compiled/worker.$step" "${options[@]}" "$worker"
  done
  mv "$compiled/worker.mir" "$compiled/worker.rtm"
fi
"$rattle" mir --crate-name app --output "$work/app.mir" "${options[@]}" \
  --interface "$compiled/worker.interface" --codegen-interface "$compiled/worker.codegen-interface" "$app"
libraries=(); for crate in "${library[@]}"; do libraries+=("$backend/lib/$crate.rtm"); done
mv "$work/app.mir" "$work/app.rtm"
"$backend/bin/rattle-wasm" --crate-name app --stack-size "$stack" --output "$out/raw.wasm" \
  "${libraries[@]}" "$compiled/worker.rtm" "$work/app.rtm" 2> "$work/report" || { cat "$work/report" >&2; exit 1; }
if ! grep -q '^statements compiled to traps: 0$' "$work/report"; then
  echo "rattle-cloudflare: the backend can't compile all of this program:" >&2; cat "$work/report" >&2; exit 1
fi
