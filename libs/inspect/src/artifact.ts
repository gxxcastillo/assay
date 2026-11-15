import { verifyAtAny } from "@assay/artifacts";
import type { ArtifactAvailability, ArtifactRecord, RecordId } from "@assay/records";
import { describeDeletion } from "@assay/store";
import type { CopyDeletion, Store } from "@assay/store";

// What one artifact is reported as: verified now against the bytes it points at, or `deleted` when
// the user deleted Assay's own copy. Shared by `show` and by export so both say the same thing.

export interface ArtifactState {
  /** The result of verifying now, `deleted` when the copy was deleted, or `not_checked` when verification was switched off. */
  readonly availability: ArtifactAvailability | "not_checked";
  readonly reason: string | null;
}

/** Every deleted copy of the project, by artifact id. Refuses while the project is restricted. */
export function deletedCopies(store: Store): ReadonlyMap<RecordId<"artifact">, CopyDeletion> {
  return new Map(store.deletions().map((deletion) => [deletion.artifact, deletion]));
}

/** What an artifact is reported as when verification ran: never `not_checked`. */
export interface VerifiedArtifactState extends ArtifactState {
  readonly availability: ArtifactAvailability;
}

/**
 * The state of one stored artifact. A deleted copy is `deleted` without any file being looked at:
 * it is recorded, not found. Otherwise the bytes are verified where the artifact is kept: a captured
 * one in Assay's copy area only, a referenced one in the places its run was read from.
 */
export async function artifactState(
  store: Store,
  id: RecordId<"artifact">,
  record: ArtifactRecord,
  roots: readonly string[],
  deleted: ReadonlyMap<RecordId<"artifact">, CopyDeletion>,
  verify?: true,
): Promise<VerifiedArtifactState>;
export async function artifactState(
  store: Store,
  id: RecordId<"artifact">,
  record: ArtifactRecord,
  roots: readonly string[],
  deleted: ReadonlyMap<RecordId<"artifact">, CopyDeletion>,
  verify: boolean,
): Promise<ArtifactState>;
export async function artifactState(
  store: Store,
  id: RecordId<"artifact">,
  record: ArtifactRecord,
  roots: readonly string[],
  deleted: ReadonlyMap<RecordId<"artifact">, CopyDeletion>,
  verify = true,
): Promise<ArtifactState> {
  const deletion = deleted.get(id);
  if (deletion !== undefined) return { availability: "deleted", reason: describeDeletion(deletion) };
  if (!verify) return { availability: "not_checked", reason: null };
  // Captured means Assay holds the bytes: they are Assay's copy or they are not there, whatever the
  // project's own files at the run's locations say.
  const places = record.custody === "captured" ? [store.copyArea] : roots;
  const checked = await verifyAtAny(record, places);
  return { availability: checked.availability, reason: "reason" in checked ? checked.reason : null };
}
