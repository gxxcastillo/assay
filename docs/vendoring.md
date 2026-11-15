# Vendoring Assay into a project

A project that uses Assay can carry its own copy of the packages it needs, committed in its repository under `vendor/assay/`. A fresh checkout then installs and runs the Assay CLI and the adapter conformance suite from files in that repository and the project's ordinary third-party dependencies: no registry, no adjacent Assay checkout, no `bun link`. Assay stays the upstream; the project decides when to take a newer snapshot, and an update is an ordinary reviewable change in the project's own history.

This page describes the tooling that makes and checks the copy. It does not describe how a particular project wires the copy into its workspace, which is the project's own documentation.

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

It uses only Bun and Node standard modules. It is one of the files it checks, so a modified copy can still report success: digest verification of the verifier by itself is a known limitation, and its protection is that it is committed and reviewed with the rest of the snapshot. `UPSTREAM.json` carries no digest of itself either, so a doctored record is caught only in review. A consumer's formatters, linters, and fix-on-commit hooks must exclude `vendor/assay/`; the verifier reports a rewritten file as changed.

## Supported Bun

Assay runs TypeScript directly on Bun and uses `bun:sqlite`; Node is not supported. The generated README states the Bun version the consumer's verification ran on, as passed with `--bun-version`; versions older than that have not been tried here. Assay itself is developed on Bun 1.3.
