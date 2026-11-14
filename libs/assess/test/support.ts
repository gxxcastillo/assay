import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { Adapter } from "@assay/adapter-contract";
import type { AnyRecord, RecordId } from "@assay/records";
import type { Store } from "@assay/store";
import { importFromAdapter, referenceAdapter, writeFrameworkRun } from "@assay/testing";
import type { BuiltRun, FrameworkRunOptions } from "@assay/testing";
import type { RescoreRequest } from "../src/index";

export const WHEN = "2031-01-01T00:00:00Z";

export interface ImportedRun {
  readonly built: BuiltRun;
  readonly original: RecordId<"assessment">;
}

/** Writes a small run in the reference format, imports it through the reference adapter, and finds its original assessment. */
export async function importRun(
  store: Store,
  root: string,
  options: Partial<FrameworkRunOptions> = {},
  transform?: (records: readonly AnyRecord[]) => readonly unknown[],
): Promise<ImportedRun> {
  const built = writeFrameworkRun(root, {
    runId: "run-1",
    arms: ["A0-base"],
    scenarios: 3,
    repetitions: 2,
    git: { commit: "aaa1111", dirty: false, changedPaths: [] },
    ...options,
  });
  await importFromAdapter(store, referenceAdapter, {
    location: built.location,
    ...(transform === undefined ? {} : { transform }),
  });
  return { built, original: originalOf(store, built) };
}

export function originalOf(store: Store, built: BuiltRun, label = "original"): RecordId<"assessment"> {
  const found = store
    .listAssessments({ run: { suite: "answers", key: { scheme: "native", runId: built.runId } } })
    .find((a) => a.record.label === label);
  if (found === undefined) throw new Error(`no ${label} assessment of ${built.runId}`);
  return found.id;
}

export const rescoreRequest = (
  assessment: RecordId<"assessment">,
  more: Partial<RescoreRequest> = {},
): RescoreRequest => ({
  assessment,
  label: "corrected",
  assessedAt: WHEN,
  evaluator: { id: "gates", revision: "4" },
  ...more,
});

/** Every file under a directory with its digest, for proving nothing was written. */
export function fingerprintTree(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else files[relative(root, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(root);
  return files;
}

/** Counts the calls made to an adapter's assess, to show a refusal happened before any scorer ran. */
export function counting(adapter: Adapter): { adapter: Adapter; calls: () => number } {
  let calls = 0;
  const assess = adapter.assess;
  if (assess === undefined) throw new Error("the adapter has no assess");
  return {
    adapter: {
      ...adapter,
      assess: (request) => {
        calls += 1;
        return assess.call(adapter, request);
      },
    },
    calls: () => calls,
  };
}

/** Marks every assessment of a run as locked: the protocol statement and warning a locked evaluation carries. */
export const lockedTransform = (records: readonly AnyRecord[]): readonly unknown[] =>
  records.map((record) => {
    if (record.kind === "run") {
      return {
        ...record,
        warnings: [
          ...record.warnings,
          { code: "locked_evaluation_protocol", message: "held-out truth was opened once; no further look" },
        ],
      };
    }
    if (record.kind === "assessment") {
      return {
        ...record,
        settings: {
          protocol: {
            kind: "locked_evaluation",
            generic_rescore: "refused",
            refusal_reason: "held-out truth was opened once with one frozen rule",
          },
        },
      };
    }
    return record;
  });

/** The adapter as one that only imports: it declares and implements no `assess`, the way Pho's adapter does. */
export function importOnly(adapter: Adapter): Adapter {
  const { assess: _assess, run: _run, ...rest } = adapter;
  return {
    ...rest,
    capabilities: { ...rest.capabilities, operations: { import: rest.capabilities.operations.import } },
  };
}
