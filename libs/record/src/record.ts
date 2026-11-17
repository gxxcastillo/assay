import { defineAdapter } from "@assay/adapter-contract";
import type { Adapter } from "@assay/adapter-contract";
import { summarizeImport } from "@assay/inspect";
import type { ImportSummary } from "@assay/inspect";
import { openStore } from "@assay/store";
import type { Environment } from "@assay/store";
import { checkedProjectId, projectIdFromConfig, storeNamed, storePathFor } from "./project";

// What `assay import <location>` does, for a project's own eval command that has just written its
// native evidence: read the location through the project's adapter, judge what came back, and import
// it into the project's store in one atomic write. Nothing here runs unless it is called, so whether
// to record at all stays the caller's decision (`recordingRequested` is the usual rule for it).

export interface RecordOptions {
  /** The project id. Without it, the `assay.config.json` found as the CLI finds it names the project; nothing else in it is used. */
  readonly project?: string;
  /** The store file. Without it, `ASSAY_STORE`, then the project's private per-user default. Relative to `cwd`. */
  readonly store?: string;
  /** The configuration file that names the project. Without it, `ASSAY_CONFIG`, then `assay.config.json` in `cwd` or the nearest parent. Relative to `cwd`. */
  readonly config?: string;
  /** The environment `ASSAY_CONFIG`, `ASSAY_STORE`, `XDG_DATA_HOME` and `HOME` are read from. Defaults to the process environment. */
  readonly env?: Environment;
  /** The directory relative paths and the configuration search start from. Defaults to the process's. */
  readonly cwd?: string;
  /** The import time handed to the adapter, as an ISO timestamp. Defaults to now. */
  readonly importedAt?: string;
}

/** What the import did, the same counts `assay import` prints and reports with `--json`. */
export interface RecordResult extends ImportSummary {
  readonly project: string;
  /** The store file the evidence went to. */
  readonly store: string;
  readonly adapter: { readonly name: string; readonly version: string; readonly system: string };
  /** The location, as given. */
  readonly location: string;
  readonly sourceVersion: string;
}

/**
 * Whether a command is to record its evidence: when it was asked to (`flag` is true) or when
 * `ASSAY_STORE` names a store (set and not blank). Anything else, including `ASSAY_CONFIG` alone,
 * means no recording, so a store is never created for someone who did not ask for one.
 */
export function recordingRequested(flag: boolean | undefined, env: Environment): boolean {
  return flag === true || storeNamed(env);
}

/**
 * Imports the native evidence at `location` into the project's store through `adapter`, as
 * `assay import` would, and reports what was stored, what was already there, and what conflicts with
 * what was there (a conflict is a result, not an error: both versions are kept).
 *
 * The adapter's `import` runs first, as `assay import` runs it, and its records go to the store as they
 * are: the store's own batch validation is the only judgment, so what imports with the CLI imports
 * here. A location the adapter cannot read stores nothing and creates no store, because the store is
 * opened only after the adapter's `import` has returned. A batch the store refuses (an invalid record,
 * a record of another project, a reference that does not resolve) is stored not at all, but the store
 * was opened for it, so one that did not exist is left empty. The store is closed whatever happens.
 *
 * Throws, unchanged, what the adapter throws (its source errors among them) and what the store throws
 * (`ImportRejectedError` for a refused batch, `StoreBusyError`, `UnsupportedStoreVersionError`,
 * `StoreLocationError`, ...); a project id that cannot be found or is malformed is a `RecordingConfigError`.
 * `describeRecordingFailure` turns any of them into one line to print.
 *
 * `location` is handed to the adapter as given: unlike the CLI it resolves no source name and checks no
 * path, because the location is the adapter's own (and the caller already has it).
 */
export async function recordEvidence(
  adapter: Adapter,
  location: string,
  options: RecordOptions = {},
): Promise<RecordResult> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  defineAdapter(adapter);
  const project =
    options.project === undefined
      ? projectIdFromConfig({ config: options.config, env, cwd })
      : checkedProjectId(options.project);
  const path = storePathFor({ project, store: options.store, env, cwd });

  const output = await adapter.import({
    project,
    location,
    importedAt: options.importedAt ?? new Date().toISOString(),
  });

  const store = openStore({ project, path });
  try {
    return {
      project: store.project,
      store: store.path,
      adapter: { name: adapter.name, version: adapter.version, system: adapter.system },
      location,
      sourceVersion: output.sourceVersion,
      ...summarizeImport(store.importRecords(output.records)),
    };
  } finally {
    store.close();
  }
}
