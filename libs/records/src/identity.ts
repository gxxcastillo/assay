import type { Digest } from "./canonical";
import { canonicalJson, digestJson } from "./canonical";
import type { AnyRecord, RecordId, RecordKind, RunKey } from "./records";

/**
 * Fields that describe one import (where the bytes were read from, who imported them and when, and
 * the link back to that import) and not the evidence itself. They are left out of the content digest
 * so that moving a source or importing it again never looks like a content change.
 */
const OUTSIDE_THE_DIGEST: Readonly<Record<RecordKind, readonly string[]>> = {
  source: ["locator", "attempt"],
  run: ["source"],
  observation: ["source"],
  artifact: ["locator", "source"],
  evaluation: ["source"],
  assessment: ["source"],
};

/**
 * A record's evidence content: its fields without the physical locations and import metadata that
 * describe one import. This is what the content digest covers, and what two versions of one identity
 * are compared on to say what differs.
 */
export function evidenceContent(record: AnyRecord): Record<string, unknown> {
  const content: Record<string, unknown> = {};
  const outside = OUTSIDE_THE_DIGEST[record.kind];
  for (const [field, value] of Object.entries(record)) {
    if (!outside.includes(field)) content[field] = value;
  }
  return content;
}

/** The digest of a record's evidence content, with physical locations and import metadata excluded. */
export function contentDigest(record: AnyRecord): Digest {
  return digestJson(evidenceContent(record));
}

/** Names this exact version of a record: its kind and content digest. */
export function recordId<K extends RecordKind>(record: AnyRecord & { kind: K }): RecordId<K> {
  return `${record.kind}:${contentDigest(record)}`;
}

function runParts(project: string, suite: string, key: RunKey): unknown[] {
  return key.scheme === "legacy" ? ["legacy", project, key.runId] : ["native", project, suite, key.runId];
}

/**
 * The logical identity of a record: what it is, independent of its content and of where it was
 * read from. Two stored versions with the same identity key are the same thing observed twice;
 * equal content digests make that a repeat, different ones make it a conflict.
 *
 * Native observations are keyed by `(project, suite, runId, armId, scenarioId, repetition)`. Legacy
 * runs, which have no run header, are keyed by project, a `legacy` marker, the run directory name,
 * and the case key, so a legacy identity can never collide with a native one and does not depend on
 * content. Generated ids such as a trial's UUID play no part in identity.
 */
export function identityKey(record: AnyRecord): string {
  return `${record.kind}:${canonicalJson(identityParts(record))}`;
}

/**
 * The identity key of a run, from the pieces that name it. It equals `identityKey` of the run
 * record, and lets an observation or an assessment point at its run without holding the run record.
 * A legacy run's identity ignores the suite.
 */
export function runIdentityKey(project: string, suite: string, key: RunKey): string {
  return `run:${canonicalJson(runParts(project, suite, key))}`;
}

function identityParts(record: AnyRecord): unknown[] {
  switch (record.kind) {
    case "source":
      return [record.project, record.system, record.sourceId];
    case "run":
      return runParts(record.project, record.suite, record.key);
    case "observation": {
      const { key } = record;
      return key.scheme === "legacy"
        ? ["legacy", record.project, key.runId, key.caseKey]
        : ["native", record.project, record.suite, key.runId, key.armId, key.scenarioId, key.repetition];
    }
    case "artifact":
      return [record.project, record.scope, record.name];
    case "evaluation":
      return [
        record.project,
        record.trial,
        record.evaluator.id,
        record.evaluator.revision,
        record.sourceEvaluationId,
      ];
    case "assessment":
      return [
        ...runParts(record.project, record.suite, record.run),
        record.armId ?? null,
        record.evaluator.id,
        record.evaluator.revision,
        record.label,
      ];
  }
}

export type EvidenceRelation =
  /** Different things; both are kept as separate evidence. */
  | "unrelated"
  /** The same thing with the same content, however and wherever it was read: a no-op. */
  | "identical"
  /** The same thing with different content: both versions are kept and the difference is reported. */
  | "conflict";

/** How a record being stored relates to one already stored. */
export function compareEvidence(existing: AnyRecord, incoming: AnyRecord): EvidenceRelation {
  if (identityKey(existing) !== identityKey(incoming)) return "unrelated";
  return contentDigest(existing) === contentDigest(incoming) ? "identical" : "conflict";
}
