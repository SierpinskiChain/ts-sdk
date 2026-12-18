#!/usr/bin/env bash
# Build the sample counter to WASM.
#
# Zig is required for the Zig sample. AssemblyScript is optional; install it
# with `npm i -D assemblyscript` or run `npx asc` on a machine with it cached.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"

echo "Building Zig counter..."
zig build-exe -target wasm32-freestanding -O ReleaseSmall -fno-entry -rdynamic \
  --export=increment --export=reset --export=query_count \
  counter.zig -femit-bin=zig-counter.wasm
ls -lh zig-counter.wasm

if command -v asc >/dev/null 2>&1; then
  echo "Building AssemblyScript counter..."
  asc counter.ts -o as-counter.wasm --optimize --runtime stub --use abort= \
    --initialMemory 2 --maximumMemory 256
  ls -lh as-counter.wasm
elif [ -x node_modules/.bin/asc ]; then
  echo "Building AssemblyScript counter..."
  node_modules/.bin/asc counter.ts -o as-counter.wasm --optimize --runtime stub \
    --use abort= --initialMemory 2 --maximumMemory 256
  ls -lh as-counter.wasm
else
  echo "Skipping AssemblyScript build: 'asc' not found."
  echo "  npm install && npm run build:as"
fi
