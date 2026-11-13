import { isIndependentRepetition, observationOrigin } from "@assay/records";
import type { EvaluationRecord } from "@assay/records";
import { repetitionOf } from "./side";
import type { ResolvedSide, Unit } from "./side";
import type { CaseSide, CaseSideStatus, EvidenceLink } from "./types";
import { compareText } from "./util";

/** What one side holds for one case key: its trials, how they count, and what the case's digest says. */
export interface CaseData {
  readonly caseKey: string;
  readonly units: readonly Unit[];
  /**
   * The trials whose results the case's tallies and evidence count: independent, completed, and
   * members of the population. Reused trials and trials that failed, were interrupted, or were skipped
   * are in `units` and in the side's repetition counts, but are not here.
   */
  readonly assessed: readonly Unit[];
  readonly side: CaseSide;
}

const independent = (unit: Unit): boolean => isIndependentRepetition(unit.observation.record);
const completed = (unit: Unit): boolean => unit.observation.record.outcome === "completed";

function digestOf(units: readonly Unit[]): CaseSide["digest"] {
  const states = units.map((u) => u.observation.record.scenarioDigest);
  const lacking = states.filter((s) => s.state === "missing");
  if (lacking.length > 0) {
    const first = lacking[0];
    const reason = first?.state === "missing" ? first.reason : "not recorded";
    return {
      state: "unknown",
      reason: `the scenario digest is missing on ${lacking.length} of ${states.length} observations: ${reason}`,
    };
  }
  const digests = [...new Set(states.flatMap((s) => (s.state === "known" ? [s.value] : [])))].sort(
    compareText,
  );
  const [only] = digests;
  return digests.length === 1 && only !== undefined
    ? { state: "known", digest: only }
    : { state: "inconsistent", digests };
}

function expectationsOf(assessed: readonly Unit[]): CaseSide["expectations"] {
  const evaluations: EvaluationRecord[] = assessed.flatMap((u) =>
    u.member === undefined ? [] : [u.member.evaluation],
  );
  if (evaluations.length === 0)
    return { state: "unknown", reason: "no independent member evaluation on this side" };
  const lacking = evaluations.filter((e) => e.expectations.state === "missing");
  if (lacking.length > 0) {
    const first = lacking[0]?.expectations;
    return {
      state: "unknown",
      reason: `the expectation digest is missing on ${lacking.length} of ${evaluations.length} evaluations: ${first?.state === "missing" ? first.reason : "not recorded"}`,
    };
  }
  const digests = [
    ...new Set(evaluations.flatMap((e) => (e.expectations.state === "known" ? [e.expectations.value] : []))),
  ].sort(compareText);
  return { state: "known", digests };
}

function statusOf(units: readonly Unit[]): CaseSideStatus {
  const members = units.filter((u) => u.member !== undefined);
  if (members.some((u) => independent(u) && completed(u))) return "assessed";
  if (members.some((u) => !independent(u))) return "reused_only";
  const outcomes = units.map((u) => u.observation.record.outcome);
  if (outcomes.some((o) => o === "failed" || o === "interrupted")) return "failed";
  if (outcomes.some((o) => o === "skipped")) return "skipped";
  return "unassessed";
}

function linkOf(unit: Unit): EvidenceLink {
  const record = unit.observation.record;
  return {
    trial: unit.identity,
    key: record.key,
    observation: unit.observation.id,
    outcome: record.outcome,
    origin: observationOrigin(record),
    independent: independent(unit),
    derivedFrom: record.derivedFrom ?? null,
    evaluation: unit.member?.evaluationId ?? null,
    basis: unit.member?.basis ?? null,
    judgedObservation: unit.member?.evaluation.observation ?? null,
    conflict: unit.observation.conflict,
  };
}

/** Groups a side's trials by case key and says what each case holds. Ordered by case key. */
export function casesOf(side: ResolvedSide): Map<string, CaseData> {
  const grouped = new Map<string, Unit[]>();
  for (const unit of side.units) {
    // A member whose trial is outside the assessment's scope joins no case: see `Unit`.
    if (!unit.inScope) continue;
    const group = grouped.get(unit.caseKey);
    if (group === undefined) grouped.set(unit.caseKey, [unit]);
    else group.push(unit);
  }
  const cases = new Map<string, CaseData>();
  for (const caseKey of [...grouped.keys()].sort(compareText)) {
    const units = [...(grouped.get(caseKey) ?? [])].sort(
      (a, b) =>
        repetitionOf(a.observation.record) - repetitionOf(b.observation.record) ||
        compareText(a.identity, b.identity),
    );
    const assessed = units.filter((u) => u.member !== undefined && independent(u) && completed(u));
    cases.set(caseKey, {
      caseKey,
      units,
      assessed,
      side: {
        status: statusOf(units),
        digest: digestOf(units),
        repetitions: {
          observed: units.length,
          assessed: assessed.length,
          reused: units.filter((u) => !independent(u)).length,
          failed: units.filter((u) => ["failed", "interrupted"].includes(u.observation.record.outcome))
            .length,
        },
        expectations: expectationsOf(assessed),
        evidence: units.map(linkOf),
      },
    });
  }
  return cases;
}
