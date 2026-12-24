#!/bin/bash
# compile.sh TOOLCHAIN WORKER_CRATE APP_ROOT OUT STACK_BYTES: Rattle source to OUT/raw.wasm. x86-64 Linux with AVX2.
# This is the only file that knows which WebAssembly backend is used.
set -euo pipefail
tools=$1 worker=$2 app=$3 out=$4 stack=$5
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
library=(core os access global alloc heap std)
interfaces=$tools/interfaces/toolchain/root/bazel-out/k8-fastbuild/bin/library
options=(--library-crates core,os,access,heap,global,alloc,std)
for crate in "${library[@]}"; do
  options+=(--interface "$interfaces/$crate/$crate.rti" --codegen-interface "$interfaces/$crate/$crate.rtc")
done
for step in interface codegen-interface mir; do
  "$tools/rattle" "$step" --crate-name worker --output "$work/worker.$step" "${options[@]}" "$worker"
done
"$tools/rattle" mir --crate-name app --output "$work/app.mir" "${options[@]}" \
  --interface "$work/worker.interface" --codegen-interface "$work/worker.codegen-interface" "$app"
libraries=(); for crate in "${library[@]}"; do libraries+=("$tools/backend/lib/$crate.rtm"); done
mv "$work/worker.mir" "$work/worker.rtm"; mv "$work/app.mir" "$work/app.rtm"
"$tools/backend/bin/rattle-wasm" --crate-name app --stack-size "$stack" --output "$out/raw.wasm" \
  "${libraries[@]}" "$work/worker.rtm" "$work/app.rtm" 2> "$work/report" || { cat "$work/report" >&2; exit 1; }
if ! grep -q '^statements compiled to traps: 0$' "$work/report"; then
  echo "rattle-cloudflare: the backend can't compile all of this program:" >&2; cat "$work/report" >&2; exit 1
fi
