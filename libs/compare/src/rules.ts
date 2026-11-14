import type { Json, Known } from "@assay/records";
import type { ResolvedSide } from "./side";
import type { Acceptance, ComparisonPolicy, ScorerDifference, ScorerDifferenceKind } from "./types";
import { same } from "./util";

// The comparison-level questions every later step asks: do the scorers match, and do the sides share
// a context. Each answer is data the flags, the labels, and the metric comparison read.

export type Relation = "same" | "differs" | "unknown";

/** How the two sides' scorers differ, or that they are the same and known to be. */
export function scorerDifferences(baseline: ResolvedSide, candidate: ResolvedSide): ScorerDifferenceKind[] {
  const a = baseline.assessment.evaluator;
  const b = candidate.assessment.evaluator;
  const found: ScorerDifferenceKind[] = [];
  if (a.id !== b.id) found.push("evaluator_id");
  if (a.revision !== b.revision) found.push("evaluator_revision");
  if (a.kind !== b.kind) found.push("evaluator_kind");
  if ((a.model ?? null) !== (b.model ?? null)) found.push("model");
  if ((a.prompt ?? null) !== (b.prompt ?? null)) found.push("prompt");
  if (a.scorerCommit.state === "known" && b.scorerCommit.state === "known") {
    if (a.scorerCommit.value !== b.scorerCommit.value) found.push("scorer_commit");
  } else {
    found.push("scorer_attribution_unknown");
  }
  return found;
}

export interface ScorerAnalysis {
  readonly differences: readonly ScorerDifferenceKind[];
  /** The policy's answer, when it was asked (there were differences and a policy). */
  readonly acceptance: Acceptance | null;
  /** Whether the sides can be read as assessed by the same rules: no differences, or the policy accepted them. */
  readonly comparable: boolean;
}

export function analyzeScorers(
  baseline: ResolvedSide,
  candidate: ResolvedSide,
  policy: ComparisonPolicy | undefined,
  sameRun: boolean,
): ScorerAnalysis {
  const differences = scorerDifferences(baseline, candidate);
  if (differences.length === 0) return { differences, acceptance: null, comparable: true };
  if (policy === undefined) return { differences, acceptance: null, comparable: false };
  const question: ScorerDifference = {
    differences,
    baseline: baseline.context,
    candidate: candidate.context,
    sameRun,
  };
  const acceptance: Acceptance =
    policy.acceptScorerDifference === undefined
      ? { accepted: false, reason: "the policy does not accept a scorer difference" }
      : policy.acceptScorerDifference(question);
  return { differences, acceptance, comparable: acceptance.accepted };
}

function relation(baseline: Known<unknown>, candidate: Known<unknown>): Relation {
  if (baseline.state !== "known" || candidate.state !== "known") return "unknown";
  return same(baseline.value, candidate.value) ? "same" : "differs";
}

function declared(settings: Json, key: string): Json | undefined {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return undefined;
  return (settings as Record<string, Json>)[key];
}

/** The keys at which two declared contexts differ, when both are objects; otherwise a single whole-value entry. */
function differingKeys(a: Json, b: Json): string[] {
  const isObject = (v: Json): v is Record<string, Json> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(a) || !isObject(b)) return ["(whole value)"];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((k) => !same(a[k] ?? null, b[k] ?? null))
    .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

export interface ContextAnalysis {
  readonly sameRun: boolean;
  readonly dataset: Relation;
  readonly expectationVersion: Relation;
  /** The adapter-declared comparison context (`settings.context`): same, differs (including stated on one side only), or stated on neither. */
  readonly context: "same" | "differs" | "unstated";
  readonly contextKeys: readonly string[];
  /** The project's protocol context (`settings.protocol`), likewise. */
  readonly protocol: "same" | "differs" | "unstated";
  /**
   * Whether aggregate metrics may be compared when no per-case alignment is possible: the sides share
   * a dataset (or one run), the same expectation version, and a stated context or protocol that does
   * not differ. Nothing less is enough, because without cases there is no other evidence of like for like.
   */
  readonly established: boolean;
}

function stated(
  a: Json | undefined,
  b: Json | undefined,
): { relation: "same" | "differs" | "unstated"; keys: string[] } {
  if (a === undefined && b === undefined) return { relation: "unstated", keys: [] };
  if (a === undefined || b === undefined) return { relation: "differs", keys: ["(stated on one side only)"] };
  return same(a, b) ? { relation: "same", keys: [] } : { relation: "differs", keys: differingKeys(a, b) };
}

/**
 * Whether two sides are assessments of one stored run, the same version read on both. Two runs that
 * are both absent from the store are not "the same run": nothing is known about them, so nothing is
 * shared. The one definition: the flags, the dataset, and every question put to a policy read it.
 */
function sameStoredRun(baseline: ResolvedSide, candidate: ResolvedSide): boolean {
  return (
    baseline.run !== undefined &&
    candidate.run !== undefined &&
    baseline.runIdentity === candidate.runIdentity &&
    baseline.run.id === candidate.run.id
  );
}

export function analyzeContext(baseline: ResolvedSide, candidate: ResolvedSide): ContextAnalysis {
  const sameRun = sameStoredRun(baseline, candidate);
  const bd = baseline.report.run.dataset;
  const cd = candidate.report.run.dataset;
  const dataset: Relation = sameRun ? "same" : bd === null || cd === null ? "unknown" : relation(bd, cd);
  const expectationVersion = relation(
    baseline.assessment.expectationVersion,
    candidate.assessment.expectationVersion,
  );
  const context = stated(
    declared(baseline.assessment.settings, "context"),
    declared(candidate.assessment.settings, "context"),
  );
  const protocol = stated(
    declared(baseline.assessment.settings, "protocol"),
    declared(candidate.assessment.settings, "protocol"),
  );
  const noneDiffers = context.relation !== "differs" && protocol.relation !== "differs";
  const oneStated = context.relation === "same" || protocol.relation === "same";
  return {
    sameRun,
    dataset,
    expectationVersion,
    context: context.relation,
    contextKeys: context.keys,
    protocol: protocol.relation,
    established: dataset === "same" && expectationVersion === "same" && noneDiffers && oneStated,
  };
}
