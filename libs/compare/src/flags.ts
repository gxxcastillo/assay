import type { Json } from "@assay/records";
import type { AlignmentResult } from "./align";
import type { ContextAnalysis, ScorerAnalysis } from "./rules";
import type { ResolvedSide } from "./side";
import type { Comparability, ComparisonPolicy, Flag, FlagCode, FlagSeverity, Side } from "./types";
import { compareText, same } from "./util";

// Flags are warnings, not errors: a flagged comparison still reports everything it can. Each flag says
// what is wrong and which side it concerns, in a fixed order so the same records give the same list.

export interface FlagInput {
  readonly baseline: ResolvedSide;
  readonly candidate: ResolvedSide;
  readonly scorer: ScorerAnalysis;
  readonly context: ContextAnalysis;
  readonly policy: ComparisonPolicy | undefined;
  /** Null when the cases could not be paired; the reason is `unmatchable`. */
  readonly alignment: AlignmentResult | null;
  readonly unmatchable: readonly Flag[];
}

function describeScorer(side: ResolvedSide): string {
  const e = side.assessment.evaluator;
  const commit = e.scorerCommit.state === "known" ? e.scorerCommit.value : "unattributed";
  return `${e.id} revision ${e.revision} at ${commit}`;
}

export function collectFlags(input: FlagInput): Comparability {
  const { baseline, candidate, scorer, context, policy, alignment } = input;
  const flags: Flag[] = [];
  const add = (
    code: FlagCode,
    severity: FlagSeverity,
    side: Side | "both",
    message: string,
    details?: Flag["details"],
  ) => {
    flags.push({ code, severity, side, message, ...(details === undefined ? {} : { details }) });
  };
  const each = (visit: (side: Side, resolved: ResolvedSide) => void): void => {
    visit("baseline", baseline);
    visit("candidate", candidate);
  };

  if (baseline.entry.id === candidate.entry.id) {
    add(
      "same_assessment",
      "note",
      "both",
      "both sides are the same assessment, so every difference is zero by construction",
    );
  }
  each((side, s) => {
    if (s.run === undefined) {
      add(
        "run_not_stored",
        "incomplete",
        side,
        "the run's record is not stored, so its configuration, dataset, and source state are unknown",
      );
    }
  });
  for (const flag of input.unmatchable) flags.push(flag);
  each((side, s) => {
    if (!s.perCase) {
      add(
        "per_case_data_unavailable",
        "incomplete",
        side,
        "the source retains no per-case data for this side (no members and no observations); per-case overlap is unavailable, which is a stated limit of the evidence, not an error",
      );
    }
  });

  // Context: what the two sides were measured on. When cases are paired, the dataset and the expectation
  // version are only labels for what the cases already say one by one (scenario digest, expectation
  // digest), and a case where they differ is withheld on its own, so the comparison is incomplete (some
  // cases cannot be compared), not incomparable as a whole. Without paired cases there is nothing else to
  // show the sides share an input, so it stays incomparable.
  const paired = alignment !== null;
  if (context.dataset === "differs") {
    add(
      "dataset_differs",
      paired ? "incomplete" : "incomparable",
      "both",
      paired
        ? "the sides name different datasets or dataset digests; each case is matched by its own scenario digest, and a case whose input changed is not labelled"
        : "the sides name different datasets or dataset digests",
      {
        baseline: baseline.report.run.dataset,
        candidate: candidate.report.run.dataset,
      } as Json,
    );
  } else if (context.dataset === "unknown") {
    add(
      "dataset_unknown",
      "incomplete",
      "both",
      "the dataset is not known on at least one side, so shared dataset context cannot be established",
    );
  }
  if (context.context === "differs") {
    add(
      "context_differs",
      "incomparable",
      "both",
      `the sides' declared comparison context differs (${context.contextKeys.join(", ")})`,
      {
        keys: [...context.contextKeys],
      },
    );
  } else if (context.context === "unstated" && context.protocol === "unstated" && alignment === null) {
    add(
      "context_unstated",
      "incomplete",
      "both",
      "neither side states a comparison context (settings.context or settings.protocol), so aggregate metrics cannot be shown to share one",
    );
  }
  if (context.protocol === "differs") {
    add(
      "protocol_differs",
      "incomparable",
      "both",
      "the sides' declared protocol differs or is stated on one side only",
    );
  }
  if (context.expectationVersion === "differs") {
    add(
      "expectation_version_differs",
      paired ? "incomplete" : "incomparable",
      "both",
      paired
        ? "the sides were assessed against different expectation versions; each case is compared by its own expectation digest, and a case assessed against different expectations is not labelled"
        : "the sides were assessed against different expectation versions",
      {
        baseline: baseline.assessment.expectationVersion,
        candidate: candidate.assessment.expectationVersion,
      } as Json,
    );
  } else if (context.expectationVersion === "unknown") {
    add(
      "expectation_version_unknown",
      "incomplete",
      "both",
      "the expectation version is not known on at least one side",
    );
  }
  if (alignment !== null && alignment.expectationsDiffer > 0) {
    add(
      "expectations_differ",
      "incomplete",
      "both",
      `${alignment.expectationsDiffer} shared case(s) were assessed against different expectation digests on the two sides; those cases are not labelled`,
      { cases: alignment.expectationsDiffer },
    );
  }

  // Scorer: a difference may be a scorer change rather than a system change.
  const accepted = scorer.acceptance?.accepted === true;
  const acceptedBy = (text: string): string =>
    accepted && policy !== undefined && scorer.acceptance !== null
      ? `${text}; accepted by policy ${policy.id}: ${scorer.acceptance.reason}`
      : text;
  const severity = (s: FlagSeverity): FlagSeverity => (accepted ? "note" : s);
  const kinds = new Set(scorer.differences);
  const evaluatorKinds = scorer.differences.filter((k) =>
    ["evaluator_id", "evaluator_revision", "evaluator_kind", "model", "prompt"].includes(k),
  );
  if (evaluatorKinds.length > 0) {
    add(
      "evaluator_differs",
      severity("incomparable"),
      "both",
      acceptedBy(
        `the evaluator differs (${evaluatorKinds.join(", ")}): ${describeScorer(baseline)} against ${describeScorer(candidate)}. Differences between the sides may reflect the scorer change, not a change in the system`,
      ),
      { differences: [...evaluatorKinds] },
    );
  }
  if (kinds.has("scorer_commit")) {
    add(
      "scorer_differs",
      severity("incomparable"),
      "both",
      acceptedBy(
        `the scorer attribution differs (${describeScorer(baseline)} against ${describeScorer(candidate)}). Differences between the sides may reflect the scorer change and are not evidence that the system improved`,
      ),
    );
  }
  if (kinds.has("scorer_attribution_unknown")) {
    add(
      "scorer_attribution_unknown",
      severity("incomplete"),
      "both",
      acceptedBy(
        "a scorer code revision is not attributed on at least one side, so the sides cannot be shown to have been scored by the same code",
      ),
    );
  }

  // Review.
  const bReview = baseline.report.coverage.review;
  const cReview = candidate.report.coverage.review;
  if (bReview.status !== cReview.status) {
    add(
      "review_coverage_differs",
      "incomparable",
      "both",
      `review coverage differs: the baseline is ${bReview.status} (${bReview.amended} amended, ${bReview.pendingReview} pending review) and the candidate is ${cReview.status} (${cReview.amended} amended, ${cReview.pendingReview} pending review). Criteria a person decides are counted on one side only`,
      { baseline: bReview.status, candidate: cReview.status },
    );
  }
  each((side, s) => {
    const review = s.report.coverage.review;
    if (review.pendingReview > 0) {
      add(
        "pending_review",
        "incomplete",
        side,
        `${review.pendingReview} of ${s.report.coverage.units.assessed} assessed units are pending review; their unevaluated criteria carry no verdict and cannot be compared`,
        { pendingReview: review.pendingReview, assessed: s.report.coverage.units.assessed },
      );
    }
  });

  // Coverage gaps.
  each((side, s) => {
    const units = s.report.coverage.units;
    const unassessed = units.unassessed ?? units.observedUnassessed;
    if (unassessed > 0) {
      add(
        "units_unassessed",
        "incomplete",
        side,
        `${unassessed} unit(s) are not in the assessed population${units.expected.state === "known" ? ` (of ${units.expected.value} expected)` : ` (of ${units.observed.trials} observed)`}`,
        { unassessed },
      );
    }
    const failed = units.observed.failed + units.observed.interrupted;
    if (failed > 0) {
      add(
        "units_failed",
        "incomplete",
        side,
        `${failed} observed unit(s) failed or were interrupted and produced no complete output`,
        { failed },
      );
    }
    if (units.unresolved > 0) {
      add(
        "unresolved_members",
        "incomplete",
        side,
        `${units.unresolved} member(s) of the population could not be read from the store`,
        {
          unresolved: units.unresolved,
        },
      );
    }
    const metrics = s.report.coverage.metrics;
    if (metrics.uncomputable > 0) {
      add(
        "uncomputable_metrics",
        "incomplete",
        side,
        `${metrics.uncomputable} metric(s) are uncomputable (${metrics.uncomputableNames.join(", ")}); uncomputable is not zero and no delta is computed from it`,
        { names: [...metrics.uncomputableNames] },
      );
    }
  });

  // A metric both sides record, declared with a different direction of improvement, may not be read as
  // the same measure: its delta is shown, and it is never labelled.
  const differing = baseline.assessment.metrics
    .filter((m) => candidate.assessment.metrics.some((o) => o.name === m.name && o.direction !== m.direction))
    .map((m) => m.name)
    .sort(compareText);
  if (differing.length > 0) {
    add(
      "metric_directions_differ",
      "incomplete",
      "both",
      `${differing.length} metric(s) are declared with a different direction of improvement on the two sides (${differing.join(", ")}); their deltas are shown and none is labelled`,
      { names: differing },
    );
  }

  // Alignment.
  if (alignment !== null) {
    const counts = alignment.counts;
    if (counts.changedIdentity > 0) {
      add(
        "changed_identity_unclassified",
        "note",
        "both",
        `${counts.changedIdentity} shared case(s) changed scenario identity and the adapter's declaration of what the digest covers cannot say whether the input changed: input equivalence is unknown, and improvement claims are withheld for them`,
        { cases: counts.changedIdentity },
      );
    }
    if (counts.sameId > 0) {
      add(
        "same_id_only",
        "note",
        "both",
        `${counts.sameId} shared case(s) match by id only (a scenario digest is not known on both sides); same id is not evidence of the same input, and improvement claims are withheld for them`,
        { cases: counts.sameId },
      );
    }
    if (alignment.repetitionsDiffer > 0) {
      add(
        "repetitions_differ",
        "note",
        "both",
        `${alignment.repetitionsDiffer} shared case(s) have a different number of independent assessed repetitions on the two sides; tallies are counts, not rates, and those cases are not labelled`,
        { cases: alignment.repetitionsDiffer },
      );
    }
    each((side, _s) => {
      const n = alignment.inconsistentDigests[side];
      if (n > 0) {
        add(
          "scenario_digest_inconsistent",
          "incomplete",
          side,
          `${n} case(s) have repetitions whose scenario digests disagree on this side; they match by id only`,
          { cases: n },
        );
      }
    });
  }

  // Configuration is what an experiment usually varies, so a difference is reported, not treated as a fault.
  const configurationParts: string[] = [];
  const bRun = baseline.report.run.configuration;
  const cRun = candidate.report.run.configuration;
  if (!context.sameRun && bRun !== null && cRun !== null && !same(bRun, cRun)) configurationParts.push("run");
  const bArm = baseline.report.arm?.configuration ?? null;
  const cArm = candidate.report.arm?.configuration ?? null;
  if (!same(bArm, cArm)) configurationParts.push("arm");
  if (configurationParts.length > 0) {
    add(
      "configuration_differs",
      "note",
      "both",
      `the effective configuration differs (${configurationParts.join(" and ")}); a configuration difference is what an experiment tests and is not by itself a reason to distrust the comparison`,
      { parts: configurationParts },
    );
  }

  // Evidence integrity.
  each((side, s) => {
    const observations = s.units.filter((u) => u.observation.conflict).length;
    const evaluations = s.units.filter((u) => u.member?.conflict === true).length;
    const run = s.report.run.conflict;
    const assessment = s.report.assessment.conflict;
    const selected =
      s.units.filter((u) => !u.observation.isDefault).length +
      (s.run !== undefined && !s.run.isDefault ? 1 : 0);
    if (run || assessment || observations > 0 || evaluations > 0) {
      add(
        "conflicting_versions",
        "incomplete",
        side,
        `conflicting stored versions: ${[
          assessment ? "the assessment" : null,
          run ? "the run" : null,
          observations > 0 ? `${observations} observation(s)` : null,
          evaluations > 0 ? `${evaluations} evaluation(s)` : null,
        ]
          .filter((x) => x !== null)
          .join(
            ", ",
          )}. A conflicting version is never another execution, repetition, or cost; the ${selected > 0 ? "selected" : "first-stored"} version was read`,
        { assessment, run, observations, evaluations, selected },
      );
    }
    const outside = s.units.filter((u) => !u.inScope);
    if (outside.length > 0) {
      add(
        "member_out_of_scope",
        "incomplete",
        side,
        `${outside.length} member trial(s) lie outside the assessment's ${s.assessment.armId === undefined ? "run" : "arm or run"}; they are read, kept out of every case and repetition count, and the cases they would belong to are not labelled`,
        {
          trials: outside.map((u) => u.identity),
          cases: [...new Set(outside.map((u) => u.caseKey))].sort(compareText),
        },
      );
    }
    const other = s.units.filter(
      (u) => u.member !== undefined && u.member.evaluation.observation !== u.observation.id,
    ).length;
    if (other > 0) {
      add(
        "evaluation_of_other_version",
        "incomplete",
        side,
        `${other} evaluation(s) judged a different stored version of their trial than the one this comparison read`,
        { evaluations: other },
      );
    }
    const deleted = s.units.filter((u) => u.deletedOutputs > 0);
    if (deleted.length > 0) {
      add(
        "evidence_deleted",
        "incomplete",
        side,
        `${deleted.length} observation(s) have a saved output whose Assay copy was deleted; their judgments can no longer be checked against it, so the cases they belong to are not labelled`,
        { observations: deleted.length, trials: deleted.map((u) => u.identity) },
      );
    }
    const reused = s.report.coverage.units.reused;
    if (reused > 0) {
      add(
        "replay_lineage",
        "note",
        side,
        `${reused} observation(s) reuse or replay another observation; each links to the observation it derives from and adds no independent repetition or spend`,
        { reused },
      );
    }
    // Two arms of one run share its warnings: state them once.
    if (side === "candidate" && context.sameRun) return;
    for (const warning of s.report.run.warnings) {
      add("run_warning", "note", context.sameRun ? "both" : side, `${warning.code}: ${warning.message}`, {
        code: warning.code,
      });
    }
  });

  const status: Comparability["status"] = flags.some((f) => f.severity === "incomparable")
    ? "incomparable"
    : flags.some((f) => f.severity === "incomplete")
      ? "incomplete"
      : "clear";
  return { status, flags };
}
