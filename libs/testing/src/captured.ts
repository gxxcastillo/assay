import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { recordId } from "@assay/records";
import type { AnyRecord, RecordId } from "@assay/records";
import type { Store } from "@assay/store";

// Fixtures for the one thing no adapter in this repository produces yet: artifacts whose bytes Assay
// holds (custody `captured`). `capturedTransform` rewrites what an adapter yielded so every artifact
// is captured, and keeps every relationship pointing at the exact version it now has; `placeCopies`
// puts the bytes where a capture would have: in the store's copy area, at the artifact's locator.
// Use them as `importFromAdapter(store, adapter, { location, transform: capturedTransform })` and then
// `placeCopies(store, location)`.

const WRITE_ORDER = ["source", "run", "artifact", "observation", "evaluation", "assessment"] as const;

/** The records with every artifact captured, and every reference to a rewritten record rewritten too. */
export function capturedTransform(records: readonly AnyRecord[]): readonly AnyRecord[] {
  const renamed = new Map<RecordId, RecordId>();
  const through = <T extends RecordId>(id: T): T => (renamed.get(id) as T | undefined) ?? id;
  const out: AnyRecord[] = [];
  for (const kind of WRITE_ORDER) {
    for (const record of records) {
      if (record.kind !== kind) continue;
      let next: AnyRecord = record;
      switch (record.kind) {
        case "artifact":
          next = { ...record, custody: "captured" };
          break;
        case "observation":
          next = {
            ...record,
            outputs: record.outputs.map((o) => ({ ...o, artifact: through(o.artifact) })),
            ...(record.derivedFrom === undefined ? {} : { derivedFrom: through(record.derivedFrom) }),
          };
          break;
        case "evaluation":
          next = {
            ...record,
            observation: through(record.observation),
            ...(record.supersedes === undefined ? {} : { supersedes: through(record.supersedes) }),
          };
          break;
        case "assessment":
          next = {
            ...record,
            members: record.members.map((m) => ({ ...m, evaluation: through(m.evaluation) })),
            ...(record.supersedes === undefined ? {} : { supersedes: through(record.supersedes) }),
          };
          break;
        case "source":
        case "run":
          break;
      }
      renamed.set(recordId(record), recordId(next));
      out.push(next);
    }
  }
  return out;
}

/**
 * Copies the files of every captured artifact the store holds from where the run was read (`location`,
 * which the artifact locators are relative to) into the store's copy area.
 */
export function placeCopies(store: Store, location: string): number {
  let placed = 0;
  const seen = new Set<string>();
  for (const summary of store.listRuns()) {
    for (const observation of store.listObservations({ run: summary.ref })) {
      for (const output of observation.record.outputs) {
        const artifact = store.getVersion(output.artifact)?.record;
        if (artifact?.kind !== "artifact" || artifact.custody !== "captured" || seen.has(artifact.locator)) {
          continue;
        }
        seen.add(artifact.locator);
        const target = join(store.copyArea, artifact.locator);
        mkdirSync(dirname(target), { recursive: true });
        copyFileSync(resolve(location, artifact.locator), target);
        placed += 1;
      }
    }
  }
  return placed;
}
