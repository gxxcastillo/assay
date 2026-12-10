# @assay/record

Lets a project's own eval command put the evidence it has just written into Assay's store in the same process, so the separate `assay import <dir>` step is not needed. It does what `assay import` does and nothing more: the project's adapter reads the native files, the result is judged, and the records are imported as one atomic write. Runners, scoring, file formats and what counts as acceptable stay the project's.

```ts
import { describeRecordingFailure, recordEvidence, recordingRequested } from "@assay/sdk/record";

// The caller decides whether to record at all. Nothing in this library runs unless it is called.
if (recordingRequested(options.record, process.env)) {
  try {
    const result = await recordEvidence(adapter, location, { env: process.env, cwd: process.cwd() });
    // result.stored, result.unchanged, result.conflicts, result.byKind, result.conflictList, result.store
  } catch (error) {
    // The eval itself succeeded: warn, keep its exit code, and name the command to retry.
    console.warn(`${describeRecordingFailure(error)} Retry: assay import ${location}`);
  }
}
```

## Opting in

`recordingRequested(flag, env)` is true when `flag` is `true` or when `env.ASSAY_STORE` is set and not blank. `ASSAY_CONFIG`, an `assay.config.json` on disk and the default store location never turn recording on; they only say where a requested recording goes. A command that is not asked to record never calls this library, so it never creates or opens a store.

## What `recordEvidence(adapter, location, options)` does

1. **The project id** is `options.project`, or the one in the project's configuration file: `options.config`, then `ASSAY_CONFIG`, then the nearest `assay.config.json` in `cwd` or a parent, as the CLI finds it. The file is validated, only its project id is used, and the adapter module it names is never loaded (the caller passes the adapter).
2. **The store file** is `options.store`, then `ASSAY_STORE` (an empty or blank value counts as not given, in the option as in the environment), then the project's private default (`$XDG_DATA_HOME/assay/projects/<project>/store.sqlite`, refused inside a Git repository). Relative paths are relative to `cwd`. `env` and `cwd` default to the process's; pass them to keep a test off the real store.
3. **The adapter's `import`** is called with the project, `location` exactly as given (it is the adapter's own; nothing is resolved or checked) and `importedAt` (default now), as the CLI calls it. The records it yields go to the store as they are, so what `assay import` accepts is accepted here and what it refuses is refused here: the store's own batch validation is the only judgment. The store is opened only after the adapter's `import` has returned, so a source the adapter cannot read creates no store.
4. **The store is opened, the records imported, and the store closed** in a `finally`, whatever happens.

It returns the project, the store path, the adapter's name, version and system, the location, the source version, and the counts `assay import` prints and reports under `--json`: `total`, `stored`, `unchanged`, `conflicts`, `noop`, `locationOnly`, `byKind` and `conflictList`. Recording the same files again stores nothing (`noop`). A conflict, where the same identity was stored with different content, is a result: both versions are kept and `conflicts` says how many.

## Errors

Errors are thrown as they are, so a caller can tell them apart:

- `ImportRejectedError` (from the store; its `issues` say why): the store refused the batch as a whole (an invalid record, a record of another project, a reference that does not resolve). Nothing from the batch was stored. The store was opened for it, so one that did not exist is left, empty, as with `assay import`.
- Whatever the adapter throws, unchanged (`SourceFormatError`, `UnsupportedSourceVersionError`, ...); an adapter that breaks the contract (`IncompatibleContractError`, `InvalidAdapterError`).
- The store's: `StoreBusyError` (another writer held it too long; nothing was written), `UnsupportedStoreVersionError`, `StoreLocationError`, `NotAStoreError`, `StoreProjectMismatchError`.
- `RecordingConfigError`: no usable project id (no configuration, an unreadable or invalid one, a candidate configuration that cannot be examined, or a `project` option that is not a valid project id).

`describeRecordingFailure(error)` is one plain line for a warning: what happened, that the evidence files on disk are untouched, and that importing the same files again is safe because an import is idempotent. It names no retry command (the caller knows its own), shows no record content (a refused batch is reported as a count and kinds of problems), and carries only the paths the error already carries. An error it does not know is named, not quoted.

## What it does not do

- It does not load the adapter from the configuration, find sources, or run anything. The caller supplies the adapter and the location.
- It does not check the project's access restriction: neither does `assay import`, and the store has no write operation to check.
- It does not change `assay import`; the CLI and this library share the store and the summary, and nothing here judges the adapter's result beyond what the store does.
