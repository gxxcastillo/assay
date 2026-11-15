import type { CopyDeletion } from "./types";

/**
 * How a deleted copy is put to a person: when, why when it was said, and, when no file was found to
 * remove, that. The one wording every report and refusal uses (`show`, export, a rescore's refusal),
 * so they cannot drift apart.
 */
export function describeDeletion(deletion: CopyDeletion): string {
  return `Assay's copy was deleted at ${deletion.deletedAt}${deletion.reason === undefined ? "" : `: ${deletion.reason}`}${
    deletion.bytesRemoved ? "" : " (no file was found to remove)"
  }`;
}
