import type { RecordId } from "@assay/records";
import type { RunRef, Selection, Store } from "@assay/store";
import { AmbiguousSubjectError, SubjectNotFoundError } from "./errors";

export type Subject =
  | {
      readonly kind: "run";
      readonly ref: RunRef;
      /** Set when the text named a stored version of the run other than the one reads use. */
      readonly select?: Selection;
    }
  | { readonly kind: "assessment"; readonly id: RecordId<"assessment"> };

const RECORD_ID_PREFIX = /^(run|assessment):sha256:[0-9a-f]{4,64}$/;
const SCHEME_PREFIX = /^(native|legacy):(.+)$/s;

/**
 * Works out what a person meant by the text they gave `show`: a run or assessment record id (or a
 * unique prefix of one, at least four hex digits), or a run key, optionally written `native:<key>` or
 * `legacy:<key>` when the same key names both. Throws `SubjectNotFoundError` or
 * `AmbiguousSubjectError`; it never guesses between candidates.
 */
export function resolveSubject(store: Store, text: string): Subject {
  const wanted = text.trim();

  if (RECORD_ID_PREFIX.test(wanted)) {
    const found: Subject[] = [];
    const seen: string[] = [];
    if (wanted.startsWith("run:")) {
      for (const summary of store.listRuns()) {
        const evidence = summary.evidence;
        if (evidence === undefined) continue;
        for (const version of evidence.versions) {
          if (!version.id.startsWith(wanted)) continue;
          seen.push(version.id);
          found.push({
            kind: "run",
            ref: summary.ref,
            ...(version.id === evidence.id ? {} : { select: { [summary.identity]: version.id } }),
          });
        }
      }
    } else {
      for (const entry of store.listAssessments()) {
        for (const version of entry.versions) {
          if (!version.id.startsWith(wanted)) continue;
          seen.push(version.id);
          found.push({ kind: "assessment", id: version.id as RecordId<"assessment"> });
        }
      }
    }
    const exact = seen.indexOf(wanted);
    if (exact >= 0) return found[exact] as Subject;
    if (found.length === 1) return found[0] as Subject;
    if (found.length > 1) throw new AmbiguousSubjectError(wanted, seen);
    throw new SubjectNotFoundError(wanted);
  }

  const scheme = SCHEME_PREFIX.exec(wanted);
  const runId = scheme === null ? wanted : (scheme[2] as string);
  const matches = store
    .listRuns()
    .filter((s) => s.ref.key.runId === runId && (scheme === null || s.ref.key.scheme === scheme[1]));
  if (matches.length === 1) return { kind: "run", ref: (matches[0] as (typeof matches)[number]).ref };
  if (matches.length > 1) {
    throw new AmbiguousSubjectError(
      wanted,
      matches.map(
        (s) =>
          `${s.ref.key.scheme}:${s.ref.key.runId} (suite ${s.ref.suite}, ${s.evidence?.id ?? "in progress"})`,
      ),
    );
  }
  throw new SubjectNotFoundError(wanted);
}
