import type {
  AnyRecord,
  ArtifactAvailability,
  RecordId,
  RecordKind,
  ReferenceRelation,
} from "@assay/records";
import type { RunRef } from "@assay/store";

// The shapes of an export. A bundle is plain JSON-compatible data with a fixed order, so the same
// selection of the same store always yields the same bytes.

/**
 * What to export: explicit things, never "whatever looks relevant". A selection names at least one
 * thing and expands to everything needed to interpret it (see `buildBundle`).
 *
 * - `runs`: each run with all its observations, every stored version of them, their evaluations, and
 *   the assessments of the run.
 * - `assessments`: each assessment (exact version) with its member evaluations, the observations
 *   they judged, the populations it supersedes, and the run they belong to.
 * - `observations`: each observation (exact version) with its run, the artifacts it outputs, and
 *   the observation it derives from.
 * - `all`: every stored run and every stored assessment.
 */
export interface ExportSelection {
  readonly all?: boolean;
  readonly runs?: readonly RunRef[];
  readonly assessments?: readonly RecordId<"assessment">[];
  readonly observations?: readonly RecordId<"observation">[];
}

/**
 * Where the bundle goes.
 *
 * - `local`: one JSON file at `path`. Refused inside a git repository or the agent memory directory (the
 *   rule that governs the store's default location), unless `allowInsideRepository` says the person
 *   chose that; refused when the file exists, unless `overwrite`. The file is written owner-only,
 *   through a temporary file, so a reader never sees half a bundle.
 * - `hosted`: a named hosted destination. Only the gate exists in this build: it is refused unless
 *   the project enabled that destination, and even then nothing is sent, because no hosted transport
 *   exists (`HostedTransportNotImplementedError`).
 */
export type ExportDestination =
  | {
      readonly kind: "local";
      readonly path: string;
      readonly overwrite?: boolean;
      readonly allowInsideRepository?: boolean;
    }
  | { readonly kind: "hosted"; readonly name: string };

export interface BundleRecord {
  readonly id: RecordId;
  readonly kind: RecordKind;
  readonly identity: string;
  /** The record exactly as stored (including the locator it was read from, which can name a path on this machine). */
  readonly record: AnyRecord;
}

/** One logical thing and every stored version of it that is in the bundle: both sides of a conflict. */
export interface BundleIdentity {
  readonly identity: string;
  readonly kind: RecordKind;
  /** In the order stored; the first is the default a read uses. */
  readonly versions: readonly { readonly id: RecordId; readonly storedAt: string }[];
  readonly conflict: boolean;
}

export interface BundleRelation {
  readonly from: RecordId;
  readonly relation: ReferenceRelation;
  readonly to: RecordId;
}

/**
 * One artifact the records name, with whether its bytes can be had now. The bytes themselves are never
 * in the bundle; `bytes` says so on every entry.
 */
export interface BundleArtifact {
  readonly id: RecordId<"artifact">;
  readonly scope: string;
  readonly name: string;
  readonly contentDigest: string;
  readonly size: number;
  readonly mediaType: string | null;
  readonly custody: "captured" | "referenced";
  readonly locator: string;
  /** Verified when the bundle was built, or `deleted` when the user deleted Assay's copy. Never `not_checked`. */
  readonly availability: ArtifactAvailability;
  readonly reason: string | null;
  readonly bytes: "not_included";
  /** The observations of the bundle that hold it as an output, with the role it plays. */
  readonly usedBy: readonly { readonly observation: RecordId<"observation">; readonly role: string }[];
}

export interface BundleDeletion {
  readonly artifact: RecordId<"artifact">;
  readonly deletedAt: string;
  readonly reason: string | null;
  readonly bytesRemoved: boolean;
}

export interface BundleCompleteness {
  /**
   * True only when no artifact is named: every relationship and every record is in the bundle and
   * nothing it points at lives elsewhere. False whenever any artifact is named, because artifact
   * bytes are never exported; `unavailable` then says how many of those cannot be had at all.
   */
  readonly selfContained: boolean;
  readonly artifactBytes: "not_included";
  readonly artifacts: {
    readonly total: number;
    readonly byAvailability: Readonly<Record<ArtifactAvailability, number>>;
    /** Artifacts that are changed, missing, unverifiable, or deleted: not obtainable as recorded. */
    readonly unavailable: number;
  };
  /** Runs the records name that are not stored here, by identity: their configuration is not in the bundle. */
  readonly runsNotStored: readonly string[];
  readonly notes: readonly string[];
}

export interface EvidenceBundle {
  readonly format: "assay-evidence-bundle";
  readonly formatVersion: 1;
  readonly project: string;
  /** The selection as given, normalized: sorted, with duplicates removed. */
  readonly selection: {
    readonly all: boolean;
    readonly runs: readonly RunRef[];
    readonly assessments: readonly RecordId<"assessment">[];
    readonly observations: readonly RecordId<"observation">[];
  };
  readonly completeness: BundleCompleteness;
  /** Every record in the bundle, ordered by id. */
  readonly records: readonly BundleRecord[];
  /** Every logical identity in the bundle, ordered by identity. */
  readonly identities: readonly BundleIdentity[];
  /** Every exact-version reference between records of the bundle, ordered by (from, relation, to). */
  readonly relations: readonly BundleRelation[];
  readonly artifacts: readonly BundleArtifact[];
  /** Deleted copies among the bundle's artifacts, ordered by artifact id. */
  readonly deletions: readonly BundleDeletion[];
}

export type Delivery = {
  readonly kind: "local";
  readonly path: string;
  readonly bytes: number;
};

export interface ExportResult {
  readonly bundle: EvidenceBundle;
  /** The digest of the bundle's canonical content. */
  readonly digest: string;
  readonly delivery: Delivery;
}
