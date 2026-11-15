import type { CaseData } from "./cases";
import type { ResolvedSide } from "./side";
import type { Side } from "./types";

// Evidence-integrity problems decide what a label may rest on. A problem that belongs to specific
// trials withholds the cases those trials belong to (and so their criteria); a problem that cannot be
// placed in a case withholds every case and criterion label in the comparison. Aggregate metrics are
// withheld by either, and by every other `incomplete` flag (see `whyPopulationBlocks`).
//
//   comparison-wide (all cases, criteria, and metrics)    flag code
//     a member's evaluation or trial cannot be read        unresolved_members
//     the assessment or its run has conflicting versions   conflicting_versions
//     expected trials that were never observed             units_unassessed
//   one case (that case, its criteria, and metrics)
//     an observation or member evaluation of the case has
//       conflicting stored versions                        conflicting_versions
//     an evaluation judged another version of its trial    evaluation_of_other_version
//     a member trial outside the assessment's scope        member_out_of_scope
//     an output the trial's judgments rest on was a copy
//       the user deleted                                   evidence_deleted
//   already decided per case and criterion by their own rules (no extra gate here)
//     a run whose record is not stored (no digest coverage,
//       so no case's input is known to be the same)       run_not_stored
//     unassessed or failed observed trials                 units_unassessed, units_failed
//     unevaluated criteria                                 pending_review
//     scenario digests that disagree                       scenario_digest_inconsistent
//   aggregate metrics only
//     dataset or context unknown, uncomputable metrics, metric directions that differ

/** Why a side's evidence for one case is not intact, or null when it is. */
export function caseIntegrity(side: ResolvedSide, name: Side, data: CaseData): string | null {
  const parts: string[] = [];
  const observations = data.units.filter((u) => u.observation.conflict).length;
  if (observations > 0) parts.push(`${observations} observation(s) with conflicting stored versions`);
  const evaluations = data.units.filter((u) => u.member?.conflict === true).length;
  if (evaluations > 0) parts.push(`${evaluations} evaluation(s) with conflicting stored versions`);
  const other = data.units.filter(
    (u) => u.member !== undefined && u.member.evaluation.observation !== u.observation.id,
  ).length;
  if (other > 0) parts.push(`${other} evaluation(s) judging another stored version of their trial`);
  const deleted = data.units.filter((u) => u.deletedOutputs > 0).length;
  if (deleted > 0) {
    parts.push(
      `${deleted} observation(s) whose saved output was deleted, so the judgment can no longer be checked against it`,
    );
  }
  const outside = side.units.filter((u) => !u.inScope && u.caseKey === data.caseKey).length;
  if (outside > 0) {
    parts.push(
      `${outside} member trial(s) outside the assessment's arm or run, which are not counted among its repetitions`,
    );
  }
  return parts.length === 0
    ? null
    : `the evidence for the case is not intact on the ${name}: ${parts.join("; ")}`;
}

/** Reasons that no case, criterion, or metric may be labelled, whatever the case; empty when none. */
export function comparisonIntegrity(sides: readonly ResolvedSide[]): string[] {
  const reasons: string[] = [];
  for (const side of sides) {
    const name = side.side;
    const units = side.report.coverage.units;
    if (units.unresolved > 0) {
      reasons.push(`unresolved_members: ${units.unresolved} member(s) of the ${name} could not be read`);
    }
    const conflicts = [
      side.report.assessment.conflict ? "assessment" : null,
      side.report.run.conflict ? "run" : null,
    ].filter((x) => x !== null);
    if (conflicts.length > 0) {
      reasons.push(
        `conflicting_versions: the ${name}'s ${conflicts.join(" and ")} has conflicting stored versions`,
      );
    }
    // Member trials outside the assessment's scope were observed, though they are not in any case.
    const outside = side.units.filter((u) => !u.inScope).length;
    const neverObserved = units.notObserved === null ? 0 : units.notObserved - outside;
    if (neverObserved > 0) {
      reasons.push(
        `units_unassessed: ${neverObserved} expected trial(s) of the ${name} were never observed, so no case can be said to hold all its repetitions`,
      );
    }
  }
  return reasons;
}
