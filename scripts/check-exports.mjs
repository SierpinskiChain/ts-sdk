#!/usr/bin/env node
// Post-build guard for the published `exports` map.
//
// A subpath whose compiled module re-exports its own basename is a no-op: the
// build emits `require("./wallet-ui.js")` from `wallet-ui.js`, so the package
// ships an empty entry point. That is how `@sierpinskichain/sdk/wallet-ui`
// shipped as `{}` from 1.6.1 through 1.6.2 (a `src/wallet-ui.ts` shim compiled
// to the same path as `src/wallet-ui.tsx`).
//
// Run after `bun run build`; `prepublishOnly` does this automatically.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const problems = [];

for (const [subpath, targets] of Object.entries(pkg.exports ?? {})) {
  for (const [kind, rel] of Object.entries(targets)) {
    const file = resolve(root, rel);
    if (!existsSync(file)) {
      problems.push(`${subpath} (${kind}): missing ${rel}`);
      continue;
    }
    const source = readFileSync(file, "utf8");
    const reexport = /(?:require\(|from\s+)["']\.\/([A-Za-z0-9_-]+)\.js["']/g;
    for (const match of source.matchAll(reexport)) {
      const target = resolve(dirname(file), `${match[1]}.js`);
      if (target === file) {
        problems.push(`${subpath} (${kind}): ${rel} re-exports itself`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error("package export check failed:");
  for (const problem of problems) console.error(`- ${problem}`);
  process.exit(1);
}

console.log(`export check OK (${Object.keys(pkg.exports ?? {}).length} subpaths)`);
