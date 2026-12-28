#!/bin/bash
# compile.sh COMPILER WORKER_CRATE APP_ROOT OUT LIBRARY_CACHE LEVEL: Rattle source to OUT/raw.wasm. COMPILER is an unpacked
# release of disturbing/rattle, or a folder with `bin/rattle` and `library/`. That has no compiled library, so it's kept in
# LIBRARY_CACHE. Only Docker uses this script. bin/toolchain.mjs builds the native argument list.
set -euo pipefail
compiler=$1 worker=$2 app=$3 out=$4 cache=$5 level=$6

names=core,os,access,global,alloc,heap,std crates=() below=
for crate in core os access global alloc heap std; do
  if [ -e "$compiler/lib/wasm32/std.rti" ]; then
    crates+=("$crate=$compiler/lib/wasm32/$crate.rti")
  else
    crates+=("$crate=$compiler/library/$crate/src/lib.rt$below")
  fi
  below+=,$crate
done
RATTLE_CACHE=$cache exec "$compiler/bin/rattle" build --unproved --target wasm32 ${level:+"$level"} \
  --library-crates $names --crate-name app --output "$out/raw.wasm" \
  "${crates[@]}" "worker=$worker$below" "app=$app$below,worker"
