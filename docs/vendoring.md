# Vendoring Assay into a project

A project that uses Assay can carry its own copy of the packages it needs, committed in its repository under `vendor/assay/`. A fresh checkout then installs and runs the Assay CLI and the adapter conformance suite from files in that repository and the project's ordinary third-party dependencies: no registry, no adjacent Assay checkout, no `bun link`. Assay stays the upstream; the project decides when to take a newer snapshot, and an update is an ordinary reviewable change in the project's own history.

This page describes the tooling that makes and checks the copy, and what a project adds to install and use it: [wiring it in](#wiring-the-snapshot-into-a-project), [installing and running the CLI](#installing-and-running), [checking it in the project's own validation](#checking-a-snapshot-in-the-consumer), [updating, reviewing, recovering, and reverting](#taking-or-updating-a-snapshot). How a particular project documents its own choices (its adapter, its configuration, its CI) is that project's documentation. Linking an Assay checkout instead is an [optional development technique](#optional-linking-an-assay-checkout-while-developing).

## What a snapshot contains

```text
vendor/assay/
  README.md              generated for the consumer (see below)
  UPSTREAM.json          the provenance record
  NOTICE
  tsconfig.json          Assay's own strictness settings (see below)
  tools/vendor/verify.ts the consumer-side check
  apps/cli/              package.json and source
  libs/<package>/        package.json and source, for the ten libraries
```

The eleven packages are `@assay/cli`, `@assay/records`, `@assay/adapter-contract`, `@assay/artifacts`, `@assay/store`, `@assay/inspect`, `@assay/compare`, `@assay/assess`, `@assay/run`, `@assay/export`, and `@assay/testing`: the CLI with its full runtime closure, and the testing package, whose fixture builders and conformance suite a project's adapter tests import. Package names, versions, and `exports` are unchanged; every package is private, and every dependency between them is `workspace:*`.

What each package contributes is derived, not listed by hand. `tools/vendor/allowlist.ts` names the package directories and the few non-package files (`NOTICE`, `tsconfig.json`, the verifier); `tools/vendor/closure.ts` then takes, for each package, its `package.json`, the files its `exports` and `bin` name, and every file they import, following relative imports and `@assay/*` imports (including subpath exports such as `@assay/testing/conformance`). `bun tools/vendor/main.ts --list` prints the result. The derivation fails, and nothing is written, when:

- an `@assay/*` dependency or import names a package outside the allowlist, or a subpath the package does not export;
- a relative import does not resolve, or leaves its package;
- code imports a third-party package its manifest does not declare;
- a test file is reachable from runtime code;
- a package is not private, a dependency between packages is not `workspace:*`, or an `exports` entry is not a plain `./path`.

Everything else is left out: tests, documentation, per-package READMEs, memory, evidence, stores, credentials, `node_modules`, scratch output, and Assay-only tooling (this directory apart from the verifier, the boundary check). Source that nothing exports or imports is also left out.

The shipped `tsconfig.json` is a copy at `vendor/assay/tsconfig.json` and nothing more: it applies only if the consumer's own TypeScript configuration extends it or includes these files. Its `types: ["bun"]` requires `@types/bun` to be resolvable from the consumer, and its `include` globs (`apps/**`, `libs/**`, `tools/**`) are relative to its own directory, `vendor/assay/`. The consumer wires it in; the snapshot does not.

Files are byte-identical to upstream. No manifest or configuration transformation exists today; `UPSTREAM.json` has a `transformations` list (each entry a path, the upstream digest, the digest of what was written, and a reason) so that one, if ever needed, is a recorded and separately digested exception rather than a silent edit.

## The provenance record

`UPSTREAM.json` holds:

- `source.commit`: the exact Assay commit. It is the only field that changes when the content does not.
- `packages`: name, version, and path of each package.
- `files`: the sha256 of each file's upstream bytes, by path.
- `transformations`: empty.
- `generated`: files made for this consumer rather than copied, with their digests and parameters. Today that is `README.md` and its one parameter, the Bun version.
- `owned`: every file the snapshot may replace or delete, which is `files` and `generated`. `UPSTREAM.json` itself is also owned.

Keys and paths are sorted, and there are no timestamps or machine paths, so the same content produces the same bytes.

The generated `README.md` states ownership, installation, how to run the CLI, the supported Bun version, and the update procedure, including the `NOTICE` wording (this code is Gabriel's own work, covered by the terms of the repository that contains it, with no separate license granted). It is not an upstream file and is not expected to match upstream bytes. Its digest is recorded under `generated`, not in `files`, so local edits to it are detected like any other. It names no commit: an update to identical content changes `UPSTREAM.json` only.

## Taking or updating a snapshot

From an Assay checkout, with the allowlisted files committed:

```sh
bun tools/vendor/main.ts --target /path/to/consumer --bun-version 1.3.14
```

`--bun-version` is the Bun version the consumer's verification ran on, as it appears in the generated README. It is required the first time and reused afterwards unless given again. `bun run vendor -- ...` runs the same command.

| Option | Effect |
| --- | --- |
| `--dry-run` | Report what would be added, changed, and removed. Writes nothing. |
| `--discard-local-edits` | Replace or restore owned files that were edited locally. Never the default. |
| `--recover` | Restore the previous snapshot after an interrupted update (below). |
| `--source <dir>` | Take the snapshot from another Assay checkout. Default: the checkout the command is in. |
| `--list` | Print the files the snapshot would contain, and stop. |

Every run prints what was added, changed, and removed. Running again with the same source changes nothing: no file is rewritten.

### What it checks first

1. **A clean, exact commit.** The files about to be copied are compared byte for byte with what `HEAD` holds. An uncommitted edit, a staged change, or an allowlisted file that is untracked or ignored fails the run. Unrelated dirty paths (memory, documentation, code that is not in the snapshot) do not. The recorded commit is `HEAD`.
2. **No local edits in the consumer.** Each owned file in the target is compared with the digest recorded last time. If any differs, is missing, or is no longer a regular file, the run aborts before writing anything and lists the differences. That includes a file edited locally that upstream has since removed. The remedy is to review the edits (`git diff` in the consumer) and either carry them upstream or pass `--discard-local-edits`.
3. **Nothing in the way.** A new file whose path is already taken by something the previous snapshot did not own fails the run, with or without `--discard-local-edits`, unless it already holds exactly the bytes to be written.

The run only ever writes, replaces, or deletes files listed in the previous or the new `owned` list, plus `UPSTREAM.json`, and removes directories those deletions left empty. The consumer's adapters, lockfile, configuration, and any other file in `vendor/assay/` that is not owned (it is reported as a warning) are not touched. Files removed upstream are found through the previous owned list in `UPSTREAM.json`.

### How it replaces the installed tree

The complete new snapshot is first built in `vendor/.assay-staging/new/`, inside the target so that moving files into place is a rename on one filesystem, and checked the way a consumer would check it: every digest, every relative import, every package `exports` target, each `@assay/*` dependency present and `workspace:*`, the same closure derivation run again on the staged tree (it must reproduce exactly the recorded file set), and the CLI `bin` entry present, starting with a `bun` shebang, and parsing. Only then does it copy each file it is about to replace or delete into `vendor/.assay-staging/backup/`, write a journal, and rename the new files into place, `UPSTREAM.json` last. It marks the journal committed and deletes the staging directory.

- A failure while staging or checking leaves the installed tree untouched and removes the staging directory.
- A failure while moving files in is rolled back immediately from the backup.
- If the process is killed, `vendor/.assay-staging/` remains and the next snapshot refuses to run. `bun tools/vendor/main.ts --target <consumer> --recover` restores the previous snapshot exactly (or, if the update had already reached its commit marker, keeps the new one) and deletes the staging directory, then checks the installed tree against its record. Without a journal, nothing had been installed and the staging directory is simply removed.

Updating is therefore all or nothing at the level of a consumer's commit: review `git diff` in the consumer, run its checks, and commit the changed files together with the lockfile. Reverting that commit restores the previous snapshot.

### The update procedure, step by step

1. In the Assay checkout, commit whatever the snapshot should contain. Unrelated dirty paths do not matter.
2. Preview: `bun tools/vendor/main.ts --target /path/to/consumer --dry-run`. It prints the commit it would record and the files it would add, change, and remove, and writes nothing. A local edit in the consumer aborts the preview exactly as it would the update, so a dry run that succeeds is a run that will.
3. Run it without `--dry-run`. In the consumer, `git status` shows only files under `vendor/assay/`.
4. Review the diff (below), run `bun install`, then the project's own validation (which includes the verifier). Expect the lockfile to change only when a vendored `package.json` did.
5. Commit the changed vendor files and the lockfile together.

### Reviewing a snapshot diff

The diff in the consumer is the review. A snapshot of new Assay content changes `vendor/assay/UPSTREAM.json` (the commit and the digest of each changed file) and the changed files themselves, and nothing else; a snapshot of identical content at a new commit changes `UPSTREAM.json` alone.

- `git diff --stat -- vendor/assay` shows how much moved; `git diff -- vendor/assay/UPSTREAM.json` shows the old and new commit and exactly which digests changed. The `--dry-run` listing and the `files` entries that changed in `UPSTREAM.json` name the same set of files.
- Changed or added `package.json` files deserve a look first: a changed `exports`, `bin`, or dependency changes what the project can import and what installs.
- A new file listed as added is in the snapshot because some exported file now imports it; a removed one is no longer imported.
- In the Assay checkout, `git log --oneline <old commit>..<new commit> -- <path>` says why a file changed.
- Nothing about the project's adapter, configuration, lockfile, or any file outside the owned list changes by itself; the lockfile moves only when `bun install` runs.

### Recovery and revert

- **An interrupted update** (the process was killed, the machine lost power): `vendor/.assay-staging/` remains, the next snapshot refuses to run, and `bun tools/vendor/main.ts --target <consumer> --recover` restores the previous snapshot or keeps the new one if the commit marker was reached. Then run the update again.
- **A failed update** (for example the source was not clean or the staged tree did not check): the installed tree was not touched; read the message, fix the cause, run again.
- **Local edits to vendored files**: the update aborts and lists them. Either move the change upstream into Assay and take a new snapshot, or run with `--discard-local-edits` to put the upstream bytes back (an edited file that upstream removed is deleted).
- **Taking a snapshot back**: revert the project's commit that updated `vendor/assay/` and the lockfile. No Assay tooling is needed, and `bun install --frozen-lockfile` then installs the earlier snapshot. To go back without reverting history, take a snapshot from the earlier Assay commit.
- **A tree that fails the verifier** (a file changed by a formatter or an editor): `git checkout -- vendor/assay` restores what the project committed.

## Wiring the snapshot into a project

The snapshot only puts files in `vendor/assay/`. These project files make them installable and usable. Every file below is what the install proof (see [below](#proving-the-procedure)) builds and runs, so the commands in this page work as written.

**Root `package.json`.** Register the vendored packages as workspaces next to the project's own, depend on the CLI as `workspace:*`, and add the scripts:

```json
{
  "private": true,
  "type": "module",
  "workspaces": ["vendor/assay/libs/*", "vendor/assay/apps/*", "libs/*"],
  "scripts": {
    "assay": "bun vendor/assay/apps/cli/src/bin.ts",
    "vendor:verify": "bun vendor/assay/tools/vendor/verify.ts",
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "test": "bun test libs",
    "validate": "bun run vendor:verify && bun run typecheck && bun run test"
  },
  "devDependencies": {
    "@assay/cli": "workspace:*",
    "@types/bun": "^1.4.4",
    "typescript": "^7.0.2"
  }
}
```

- Every dependency on an Assay package, in the project's adapter package and anywhere else, is exactly `"@assay/<name>": "workspace:*"`. A version range such as `^0.1.0` could be satisfied from a registry, and the verifier flags it.
- `typescript` and `@types/bun` are the project's own development dependencies. The vendored tree type-checks under TypeScript 7.0.2 and 5.9.3 (the versions tried); the vendored `tsconfig.json` needs `@types/bun` to be resolvable.
- The vendored `tsconfig.json` is not applied by itself. Either check the snapshot on its own with `tsc --noEmit -p vendor/assay/tsconfig.json`, or extend it from the project's `tsconfig.json` and name what to check, vendor paths included, because an `include` of the project's own replaces the inherited one and a file it does not list is checked only where something imports it:

  ```json
  {
    "extends": "./vendor/assay/tsconfig.json",
    "include": ["libs/**/*.ts", "vendor/assay/apps/**/*.ts", "vendor/assay/libs/**/*.ts", "vendor/assay/tools/**/*.ts"],
    "exclude": ["**/node_modules"]
  }
  ```

  This runs Assay's strict settings (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, among others) over the vendored code and the project's own code together.
- Bun links a workspace package's dependencies inside that package's own `node_modules`, so `node_modules/@assay/` at the root holds only the CLI. That is expected.

**The adapter package** is the project's own code, outside `vendor/`: for example `libs/assay-adapter/package.json` naming `@assay/adapter-contract` and `@assay/records` in `dependencies` and `@assay/testing` in `devDependencies`, all `workspace:*`; its source; and its conformance test (see [adapters](adapters.md#the-conformance-suite)). Nothing in the snapshot refers to it.

**The project configuration** is `assay.config.json` at the project root, naming the adapter module by a path relative to it (see [configuration](configuration.md)). The CLI loads that module in its own process, from the project, wherever the CLI itself is run from.

**Version control.** Commit `vendor/assay/` whole, `UPSTREAM.json` and the generated README included, together with `bun.lock`. Do not ignore `vendor/`, and do not exclude the vendored `package.json` files from the commit.

**Formatters, linters, and fix-on-commit hooks must skip `vendor/assay/`.** Files are byte-identical to upstream and their digests are recorded, so a rewritten file is reported by the verifier as changed. List the directory in the ignore file or exclusion of each tool the project runs (for example `.prettierignore`, Biome's `files.includes` negation, ESLint's `ignores`, and the file patterns of any lint-staged or pre-commit hook), and in any workspace-wide task runner that would give the vendored packages tasks of their own.

## Installing and running

From a fresh checkout, with Bun on the path and nothing else of Assay's:

```sh
bun install --frozen-lockfile       # installs from the committed bun.lock; fails if it would change
bun run validate                    # verifier, type check, tests (the validation entry point above)
```

The first time a snapshot is taken into a project, run plain `bun install` to write the lockfile and commit it with the snapshot. The lockfile then names every `@assay/*` package as `@assay/<name>@workspace:vendor/assay/...` and nothing as a registry, URL, or path outside the repository. There is nothing to publish, no registry credential, no `bun link`, and no symbolic link to make by hand: Bun creates the links inside `node_modules`, and they point into `vendor/assay/`.

The CLI, with the project's configuration found from the working directory (or the nearest parent) or named explicitly:

```sh
bun run assay --help                                   # the root script
node_modules/.bin/assay --help                         # the bin Bun linked for @assay/cli (needs bun on PATH)
bun vendor/assay/apps/cli/src/bin.ts --help            # the file itself

bun run assay import /path/to/a/run --store /tmp/scratch/store.sqlite
bun run assay list --store /tmp/scratch/store.sqlite
bun run assay show <run key> --store /tmp/scratch/store.sqlite

# from any other directory
bun /path/to/project/vendor/assay/apps/cli/src/bin.ts list --config /path/to/project/assay.config.json
ASSAY_CONFIG=/path/to/project/assay.config.json bun /path/to/project/vendor/assay/apps/cli/src/bin.ts list
```

`--store` is only for trying things out. Without it the store is in the private per-user data directory, outside every repository ([store](store.md#location)). Smoke checks should always pass a temporary `--store` and invented evidence.

Adapter conformance runs as part of the project's ordinary tests (`bun test`), because the suite is `@assay/testing/conformance` in the vendored tree. The vendored packages ship no test files, so a project-wide `bun test` runs only the project's own.

## Checking a snapshot in the consumer

The verifier ships in the snapshot and needs only Bun:

```sh
bun vendor/assay/tools/vendor/verify.ts [--root <repo root>] [--vendor <vendor/assay>] [<package dir>...]
```

It exits 0 and prints a one-line summary, or exits 1 and lists each problem. It checks:

- every recorded file against its digest: missing, changed, and unexpected extra files under `vendor/assay/` (`node_modules` directories are ignored);
- every `@assay/*` dependency, optional or dev included, in the vendored manifests, in the repository's workspace packages found through the root `workspaces` globs, and in any package directory given on the command line: it must be exactly `workspace:*` and name a package of the snapshot;
- that the root `workspaces` register every vendored package, that no workspace package outside `vendor/assay/` is named `@assay/*`, and that no `overrides` or `resolutions` entry redirects one;
- when installed, that `node_modules/@assay/*` at the root and in each workspace package is a symbolic link into `vendor/assay/`.

Put it in the project's validation entry point (the `validate` script above, or the project's CI and pre-push check) before the type check and the tests, so that a missing, changed, or redirected Assay file fails the same command that everything else runs. It uses only Bun and Node standard modules. It is one of the files it checks, so a modified copy can still report success: digest verification of the verifier by itself is a known limitation, and its protection is that it is committed and reviewed with the rest of the snapshot. `UPSTREAM.json` carries no digest of itself either, so a doctored record is caught only in review. A consumer's formatters, linters, and fix-on-commit hooks must exclude `vendor/assay/`; the verifier reports a rewritten file as changed.

## Supported Bun

Assay runs TypeScript directly on Bun and uses `bun:sqlite`; Node is not supported. The generated README states the Bun version the consumer's verification ran on, as passed with `--bun-version` (use the output of `bun --version` on the machine where you ran the project's validation); versions older than that have not been tried. Assay itself is developed on Bun 1.3, and the install proof below was run on Bun 1.3.14.

## Proving the procedure

`bun run vendor:prove-install` (from an Assay checkout) builds a disposable consumer repository in a temporary directory outside the Assay tree, takes a snapshot of the checkout's HEAD into it, and checks the whole procedure above with an empty package cache and no state of the real user's (its own `HOME`, `BUN_INSTALL`, cache, and data directories, and no global links):

- `bun install` generates the lockfile, no `@assay/*` entry in it is a registry, URL, or outside path, and `bun install --frozen-lockfile` then leaves it byte-identical;
- every `node_modules/@assay/*` entry, at the root and in each package, and every `@assay/*` the runtime resolves from the project, the CLI, and a vendored package, resolves to a real path inside `vendor/assay/` of the repository;
- the conformance suite passes against a project-owned adapter; the type check covers the vendored files under Assay's settings (and fails on an injected error); the CLI imports, lists, and shows a synthetic run into a scratch store, loading the configured adapter from another working directory;
- the verifier passes, and fails on an edited vendored file, which also makes the snapshot command abort and change nothing;
- a clone of the committed repository installs frozen with a second empty cache and passes the same checks.

It needs the network, only for `bun install` to fetch ordinary third-party development dependencies, so it is not part of `bun run check`. Pass `--work-root <dir>` to choose where the temporary directory goes, `--keep` to keep it after a pass, and `--source <checkout>` to snapshot another Assay checkout. It deletes its directory on success, and keeps it on failure.

## Optional: linking an Assay checkout while developing

Developing Assay and a project's adapter side by side does not need a snapshot. In an Assay checkout (after `bun install`), `bun link` in each package directory registers it in the developer's own Bun state, and `bun link @assay/<name>` in a project that does not vendor Assay makes that project use the checkout's files live. This is a convenience for the person developing both, not an installation route: the links live outside the repository, so a fresh checkout and CI do not have them, and it has not been tried together with a vendored `vendor/assay/` tree. A project that vendors Assay has no use for it. Never commit a project that works only through links; the installation described above is the one that must pass from the committed files.
