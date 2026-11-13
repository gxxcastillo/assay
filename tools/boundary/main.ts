import { resolve } from "node:path";
import { checkBoundaries } from "./check";

// Usage: bun tools/boundary/main.ts [workspace-root]
const root = resolve(process.argv[2] ?? `${import.meta.dir}/../..`);
const violations = checkBoundaries(root);

if (violations.length === 0) {
  console.log("boundary check passed: apps import libs, libs import no apps, libs have no cycles");
} else {
  console.error(`boundary check failed with ${violations.length} violation(s):`);
  for (const v of violations) console.error(`  [${v.rule}] ${v.message}`);
  process.exit(1);
}
