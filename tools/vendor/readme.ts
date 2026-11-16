// The README written to `vendor/assay/README.md` in a consumer. It is generated, not copied from upstream
// source: the only parameter is the Bun version the consumer's verification actually ran on, and the file's
// digest is recorded under `generated` in UPSTREAM.json, apart from the upstream digests. It deliberately
// names no source commit, so an update to identical content changes UPSTREAM.json and nothing else.

export const README_PATH = "README.md";

export interface ReadmeParameters {
  /** The Bun version the snapshot was verified on in this consumer, e.g. `1.3.14`. */
  readonly bun: string;
}

export function renderReadme(params: ReadmeParameters): string {
  return `# Assay, vendored

This directory is a snapshot of Assay's packages, committed in this repository so that a fresh checkout
installs and runs the Assay CLI and the adapter conformance suite from files in this repository alone. No
registry, no adjacent Assay checkout, and no \`bun link\` are involved.

## Ownership

- Assay is the upstream. \`UPSTREAM.json\` records the source commit, the packages with their versions, and a
  sha256 digest of every file. Each upstream file here is a byte-identical copy.
- Do not edit these files. Change this repository's adapter and configuration in your own code; change Assay
  upstream and take a new snapshot. Formatters, linters, and fix-on-commit hooks must skip \`vendor/assay/\`:
  a rewritten file no longer matches its digest.
- This README is generated for this repository and is not an upstream file; \`UPSTREAM.json\` records its
  digest separately. It is the only generated file.
- Notice: this code is Gabriel's own work and is covered by the terms of the repository that contains it. It
  grants no separate license. The same words are in \`NOTICE\`.

## What is included

The snapshot holds the packages the CLI and the conformance suite need at run time, and nothing else:

- \`apps/cli\`, \`libs/records\`, \`libs/adapter-contract\`, \`libs/artifacts\`, \`libs/store\`, \`libs/inspect\`,
  \`libs/compare\`, \`libs/assess\`, \`libs/run\`, \`libs/export\`, \`libs/testing\`.
- For each: \`package.json\` and the source files its \`exports\` and \`bin\` name, plus the files those import
  (the testing package's fixture builders and conformance suite included). Package versions are upstream's;
  every package is private, and every dependency between them is \`workspace:*\`.
- \`tsconfig.json\` from upstream (see below); \`NOTICE\`; and \`tools/vendor/verify.ts\`.

Upstream tests, documentation, memory, and tooling are not copied.

### The shipped \`tsconfig.json\`

It is only a file at \`vendor/assay/tsconfig.json\`: it affects type checking only if this repository's own
TypeScript configuration extends it or includes these files. Its \`types: ["bun"]\` needs \`@types/bun\` to be
resolvable from this repository, and its \`include\` globs are relative to \`vendor/assay/\`. Either of these works:

- check the snapshot on its own: \`tsc --noEmit -p vendor/assay/tsconfig.json\`;
- or extend it from this repository's \`tsconfig.json\` (\`"extends": "./vendor/assay/tsconfig.json"\`) and list
  what to check in \`include\`, the snapshot's paths too (\`vendor/assay/apps/**/*.ts\`,
  \`vendor/assay/libs/**/*.ts\`, \`vendor/assay/tools/**/*.ts\`). An \`include\` of your own replaces the
  inherited one, and a file it does not list is checked only where something imports it.

## Installation

In the repository's root \`package.json\`:

- add \`"vendor/assay/libs/*"\` and \`"vendor/assay/apps/*"\` to \`workspaces\`;
- depend on Assay packages only as \`"@assay/<name>": "workspace:*"\`, in the adapter's package and anywhere
  else (a version range such as \`^0.1.0\` could resolve to a registry);
- add \`"@assay/cli": "workspace:*"\` to \`devDependencies\`, and a script such as
  \`"assay": "bun vendor/assay/apps/cli/src/bin.ts"\`;
- have \`typescript\` and \`@types/bun\` among the development dependencies.

Then run \`bun install\`. The snapshot needs Bun, which runs its TypeScript directly and provides
\`bun:sqlite\`; Node is not supported. Verified with Bun ${params.bun}; other versions have not been tried.

## Running the CLI

\`\`\`sh
bun run assay --help
bun vendor/assay/apps/cli/src/bin.ts --help   # the same file, without the script
\`\`\`

Run it from the project that has an \`assay.config.json\`, or pass \`--config\`. The default store is in the
user's private data directory, outside every repository.

## Checking the snapshot

\`\`\`sh
bun vendor/assay/tools/vendor/verify.ts
\`\`\`

Make it part of this repository's validation entry point, for example a script
\`"vendor:verify": "bun vendor/assay/tools/vendor/verify.ts"\` that the repository's CI or check command runs
before its type check and tests. It needs no Assay checkout. It checks every recorded digest and reports missing, changed, and unexpected
files, and checks that each \`@assay/*\` dependency in \`vendor/assay\` and in this repository's workspace
packages is \`workspace:*\` and resolves inside \`vendor/assay\`. It exits non-zero on any problem. It cannot
vouch for itself, since it is one of the files it checks; review changes to it like any other.

## Updating

From an Assay checkout at a clean, committed state (changes to the snapshot's files must be committed there;
unrelated changes do not matter):

\`\`\`sh
bun tools/vendor/main.ts --target /path/to/this/repository
\`\`\`

Run it with \`--dry-run\` first to list what would change. The command aborts, writing nothing, if a file
here differs from its recorded digest (a local edit, including to a file upstream has removed);
\`--discard-local-edits\` replaces such files deliberately. It writes only files listed in \`UPSTREAM.json\`,
stages and checks the whole new snapshot before replacing anything, and re-running with the same source
changes nothing.

If an update is interrupted, run the command again with \`--recover\`: it restores the previous snapshot
exactly, and removes the staging directory \`vendor/.assay-staging\`.

Then review \`git diff\`, run \`bun install\` and this repository's checks, and commit the changed files together
with the lockfile. Reverting that commit restores the previous snapshot.
`;
}
