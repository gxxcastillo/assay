// What a snapshot of Assay may contain. Everything else in this repository is excluded: tests, memory,
// evidence, stores, credentials, node_modules, scratch output, documentation, and Assay-only tooling.
//
// The allowlist names directories and non-package files; it does not list source files. Each package
// contributes its package.json, the files its `exports` and `bin` name, and the local import closure of
// those files (see closure.ts). The closure is derived, then checked, so a hand-kept file list cannot drift
// from what the code actually imports.

export interface Allowlist {
  /** Package directories relative to the Assay root, e.g. `libs/store`. */
  readonly packages: readonly string[];
  /** Files outside any package, e.g. `NOTICE`. They may import nothing but Node and Bun built-ins. */
  readonly files: readonly string[];
}

export const ALLOWLIST: Allowlist = {
  // The CLI and its full runtime dependency closure, plus @assay/testing, whose fixture builders and
  // conformance suite a consumer's adapter tests import.
  packages: [
    "apps/cli",
    "libs/adapter-contract",
    "libs/artifacts",
    "libs/assess",
    "libs/compare",
    "libs/export",
    "libs/inspect",
    "libs/records",
    "libs/run",
    "libs/store",
    "libs/testing",
  ],
  files: [
    // The ownership notice.
    "NOTICE",
    // Assay's own strictness settings, so the consumer's type check exercises them.
    "tsconfig.json",
    // The consumer-side digest and dependency check.
    "tools/vendor/verify.ts",
  ],
};

/**
 * Files whose `import(expression)` loads code the project supplies at run time, not code of the snapshot.
 * Any other non-literal dynamic import fails the derivation: the closure could not be proven complete.
 */
export const PROJECT_CODE_LOADERS: ReadonlySet<string> = new Set([
  // Loads the adapter module that the project's own assay.config.json names.
  "apps/cli/src/project.ts",
]);
