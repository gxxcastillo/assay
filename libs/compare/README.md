# @assay/compare

Compares two stored assessments and returns a report as plain data. The caller formats it.

```ts
import { compare } from "@assay/compare";

const report = compare(store, baselineAssessmentId, candidateAssessmentId, { policy, select });
```

Each side is named by the exact record id of an assessment. There is no "latest" or "previous"; an id that is not a stored assessment throws `AssessmentNotFoundError`. `compare` calls `store.requireAccess("inspect")` first, so a restricted project refuses. `policy` and `select` are optional: `select` reads a stored version other than the first-stored one for a run or an observation (by logical identity), and the policy is described below. A selection that names a record the comparison does not read (an observation of another arm, an evaluation, which is always read at the version its assessment names, anything outside the two assessments) throws `SelectionNotReadError` instead of being ignored.

## What the report holds

- **Both sides, resolved.** Assessment, run (with the version read), arm, evaluator and revision, scorer attribution (the run's commit as the adapter supplied it, or missing), expectation version, settings, what the run's trials did and cost, and coverage. The policy's identity is in the report, or `null` for "no policy".
- **Alignment.** Cases are paired by case key and scenario digest and counted with denominators: `matched`, `changedInput`, `changedIdentity`, `sameId`, `unmatchedBaseline`, `unmatchedCandidate` (they add up to `cases.union`), and over the shared cases, `bothAssessed`, `failed`, `unassessed`. When a side keeps no per-case data, or the sides are in different suites or key spaces, alignment is `unavailable` with the reason; that is a stated limit, not an error.
- **Cases.** One entry per case key, ordered by key, with each side's status, digest, repetition counts, expectation digests, and evidence links (observation and evaluation record ids), and per criterion both sides' tallies (`inapplicableOnBothSides` marks a criterion that never applied to the case). A case is `changed`, and listed in the text report, when it is on one side only, its alignment is not `matched`, its expectation digests differ, or its status or a criterion tally differs between the sides. Expectation digests that are only unknown do not count as differing.
- **Metrics.** Every metric either side records: a delta only where both sides are computed under one definition (and, when there is no per-case alignment, one established context). An uncomputable metric is never zero.
- **Comparability.** A list of flags, each with a severity (`incomparable`, `incomplete`, `note`), and a status: `incomparable` if any flag is, else `incomplete` if any is, else `clear`. Flags are warnings; the report still reports what it can.
- **Labels.** `no_policy`; `withheld` (a policy exists but the comparison as a whole may not be labelled, with the reasons); or `available` (items are labelled where they qualify, and each unlabelled item states why). See [When a label appears](#when-a-label-appears).

The same records and policy always give the same report: no clock, no paths, no generated ids, and a fixed order.

## How cases are matched

A case key is a native trial's scenario id (arm-qualified when the assessment names no arm and so spans arms) or a legacy trial's case key. A scenario's key under an arm is written `arm/scenario`, with a backslash and a slash escaped inside the arm id, so that two different (arm, scenario) pairs never share a key; ids without those characters read as plain `arm/scenario`. The two sides must use one key space (scenario ids of one arm, arm-qualified ids, or legacy keys): an assessment of every arm against an assessment of one arm, or a native side against a legacy one, is flagged `case_keys_differ` (`incomparable`) and its alignment is `unavailable`, because their keys cannot be matched. Within a case key:

| Alignment | Meaning |
| --- | --- |
| `matched` | Same scenario digest on both sides. Input equivalence is `established` only when the adapter's declaration says the digest covers input on both sides; otherwise `unknown`. |
| `changed_input` | Digests differ and the declaration says the digest covers input and nothing else. |
| `changed_identity` | Digests differ and the declaration cannot say which part changed: the scenario identity changed, input equivalence is unknown. |
| `same_id` | A digest is not known on one or both sides: only the id matches, which is not evidence of the same input. |
| `unmatched_baseline`, `unmatched_candidate` | On one side only. |

**Repetitions** do not pair observations: repetition numbers say nothing about which observations belong together. Each side's repetitions of a case are counted together. A case counts once in the alignment; its criterion results are tallied over that side's independent, completed, assessed observations (a failed, interrupted, skipped, or unassessed repetition stays in the repetition counts, `observed` and `failed`, and adds no result to a tally or to the evidence lists). An observation that reuses or replays another (`derivedFrom`) is never an independent repetition, adds no spend, and is shown as `reused` with its link. A conflicting stored version of a trial is not another trial: one trial per identity, the first-stored version unless selected, and a `conflicting_versions` flag.

A member trial that lies outside the scope the assessment reads (its run, and its arm when it names one) is read by identity so that it is not lost, but it is in no case: it adds to no repetition count, tally, or evidence list, so it cannot merge into an in-scope case of the same scenario. It is flagged `member_out_of_scope` (`incomplete`, with the trials and the case keys they would belong to), and the case it would belong to is not labelled. A consistent store refuses such a member when the assessment is imported; the rule covers a store that holds one anyway.

## Coverage states

`COVERAGE_STATES` and `COVERAGE_STATE_MEANINGS` define them; reports count them and none stands in for another or for zero.

- **judged**: a criterion has a verdict, `passed` or `notMet`. A verdict of not met is a result, not a gap.
- **missing**: a result the population should hold is absent (a criterion other evaluations record and this one does not, or one the other side records).
- **inapplicable**: recorded as not applying. Counted as its own state everywhere. A criterion inapplicable in every independent repetition on both sides is the one case where it does not block a label (see [When a label appears](#when-a-label-appears)).
- **failed**: an attempt produced no result: an observation that failed or was interrupted (units), or a criterion whose evaluation errored.
- **unevaluated**: recorded as not yet evaluated.
- **pending_review**: an assessed unit that still holds an unevaluated criterion (per unit, where unevaluated is per criterion result).
- **uncomputable**: a metric recorded as not computable.
- **unavailable**: the source retains no data of this kind.

Population units are counted separately: `expected` (the denominator, when known), `observed` by outcome, `assessed`, `unassessed`, `notObserved`, and `reused`.

## What makes a comparison flagged

`incomparable`: a different suite or key space (`case_keys_differ`), declared context (`settings.context`) or protocol (`settings.protocol`), evaluator, scorer attribution, or review coverage (reviewed on one side and pending on the other); and, only when cases cannot be paired, a different dataset or expectation version. When cases are paired, a different dataset, expectation version, or expectation digests on shared cases make the comparison `incomplete` instead: each case is decided by its own scenario and expectation digests (a case whose input or expectations differ has no label, with the reason), and an aggregate metric is not labelled while the datasets or expectation versions differ.

`incomplete`: no per-case data, a run not stored, an unknown dataset, expectation version, or scorer attribution, units pending review, unassessed, or failed, uncomputable metrics, a metric declared with different directions (`metric_directions_differ`), unreadable members, a member trial outside the assessment's scope (`member_out_of_scope`), conflicting stored versions, an evaluation that judged another version of its trial, a deleted saved output (`evidence_deleted`).

`note`: a configuration difference (what an experiment varies), run warnings, replayed observations, changed identity or same-id cases, differing repetition counts, a comparison of an assessment with itself.

A scorer difference is always stated as possibly reflecting the scorer change, never as a system improvement.

## When a label appears

A label is an improvement, a regression, or no change, given to a case, to a criterion of a case, or to an aggregate metric. Without a policy nothing is labelled. With one, an item is labelled only when all of these hold; otherwise it is unlabelled and `labelWithheld` states which did not.

1. **The comparison gate**, which applies to every label in the report: when cases cannot be paired, the expectation versions are known and the same (when they are paired, each case is gated by its own expectation digests); the scorers are the same or the policy accepts the difference; the comparison is not flagged `incomparable` for any reason (suite or key space, declared context or protocol, an unaccepted evaluator or scorer difference, review coverage, and, without paired cases, dataset or expectation version); and no evidence problem that cannot be placed in one case is present (see item 4). A report whose status is `incomparable` carries no label anywhere, and `labels.state` is `withheld` with the reasons. Counts, deltas, and tallies are still reported.
2. **The case's input is known to be the same.** The case is on both sides, its scenario digest matches, and the adapter declares that the digest covers input on both sides. A case that is unmatched, `changed_input`, `changed_identity`, or `same_id` is not labelled. (A run whose record is not stored declares nothing, so no case of it is labelled.)
3. **Both sides assessed the case completely and alike.** Every independent repetition on both sides was completed and assessed, and both sides hold the same number of them. A side with any failed, interrupted, skipped, or unassessed independent repetition makes the case `partially assessed`; sides with a different number of repetitions are `repetitions differ`. Either way the case and its criteria are unlabelled with that reason, and the repetition counts show what was observed and what failed. The expectation digests of the two sides must also be the same.
4. **The evidence behind the label is intact.** Every `incomplete` evidence flag has one of three scopes:
   - *The case*: an observation or member evaluation of the case has conflicting stored versions (`conflicting_versions`), an evaluation judged another stored version of its trial (`evaluation_of_other_version`), a member trial outside the assessment's scope would belong to the case (`member_out_of_scope`), or a saved output a trial's judgment rests on was an Assay copy the user deleted (`evidence_deleted`: the judgment can no longer be checked against it, and deleting is not altering, so the records are as they were and the flag says what is gone). The case, its criteria, and every aggregate metric are unlabelled; other cases are not affected.
   - *The whole comparison*: a member's trial or evaluation cannot be read (`unresolved_members`), the assessment or its run has conflicting stored versions (`conflicting_versions`), or expected trials were never observed on a side (`units_unassessed`), so it cannot be said which case lacks them. No case, criterion, or metric is labelled, and `labels.state` is `withheld` with the reason.
   - *Decided where they arise*: unassessed or failed observed trials (`units_unassessed`, `units_failed`) leave a case partially assessed (item 3); unevaluated criteria (`pending_review`) leave a criterion without a verdict (item 5); disagreeing scenario digests (`scenario_digest_inconsistent`) leave a case matched by id only (item 2); an unknown run, dataset, or context (`run_not_stored`, `dataset_unknown`, `context_unstated`) is covered by item 2 for cases and by item 7 for metrics.
5. **The criterion has a verdict from every repetition on both sides.** Each side's verdicts (`passed` plus `notMet`) must equal its number of independent repetitions of the case, and the two sides' verdict counts must be equal. An `unevaluated`, `failed`, or `missing` result in any repetition withholds the criterion, and so does an `inapplicable` one: a side that holds some has fewer verdicts than repetitions, so its tally and the other side's are taken over different denominators (`different verdict coverage`). Only then is the policy's `criterion` rule asked. One exception: a criterion that is `inapplicable` in every independent repetition on both sides, with no passed, not met, errored, unevaluated, or missing result on either, never had a verdict to give, because nothing was expected of it on this case (for example a check the case's definition does not define). It is not a gap: it stays in the case's criteria with both sides' tallies and `inapplicableOnBothSides: true`, carries no label, states `not applicable to this case on either side` as its reason, and is not asked of the policy. Inapplicable on one side only, or in only some repetitions, is not this exception: the criterion is withheld as above.
6. **The case reads as a whole only when all its criteria do.** A case's label aggregates its criteria (`mixed` when some improved and some regressed) only when every criterion either side holds is labelled, not counting a criterion inapplicable on both sides (item 5), which does not withhold it; when any other is withheld the case is unlabelled with `criterion X withheld: reason` for each, because the withheld criterion may be the one that regressed. A case whose criteria are all inapplicable on both sides has nothing to label and is unlabelled. `labelBasis` counts the criteria `labelled`, `withheld` (each of which withholds the case), and `inapplicable` (inapplicable on both sides: unlabelled by design, not a gap) apart, so the three add up to the case's criteria and no count stands in for another. Inapplicable criteria never make a case or the population incomplete: no comparability flag reads them.
7. **For an aggregate metric, the whole compared population is like for like.** When cases are paired, a metric aggregates every case on both sides, so its label needs every case to pass items 2 and 3 and 4 (none unmatched, changed, id-only, partially assessed, of a different repetition count, or with evidence that is not intact) and the evidence to be complete: no `incomplete` flag other than `uncomputable_metrics` and `metric_directions_differ` (which only affect the metrics they name), for example `dataset_unknown`, `units_unassessed`, `units_failed`, `pending_review`, `run_not_stored`, or `conflicting_versions`. The same flags withhold metric labels when no cases are paired (a source with no per-case data, or with it on one side only), except `per_case_data_unavailable`, which is the stated limit that makes metrics the only evidence. A run that is not stored is never the same run as another: its dataset is unknown. The metric must also be computed on both sides under one definition, and the policy must give a direction. Where there is no per-case alignment (an aggregate-only source) the rule is also the established-context rule in the next section.
8. **The sides declare one direction of improvement.** A metric both sides record with a different declared direction (`higher_is_better` against `lower_is_better`, or `unknown` against either) is flagged `metric_directions_differ` (`incomplete`, naming the metrics) and is not labelled (`directions differ: ...`); its delta is still computed and shown, and the text output prints both definitions. Other metrics are labelled as usual.

## Aggregate-only sources

A source that keeps summaries and no per-case data has no members and no observations. Per-case overlap is `unavailable`. Aggregate metrics are compared only when the sides share an established context: the same dataset (or the same run), the same expectation version, and a context or protocol that both sides state in `settings.context` or `settings.protocol` and that does not differ. Otherwise each metric is `withheld` with the reason and the difference is flagged. An adapter that wants its summaries compared states the context under `settings.context`.

## The policy hook

Within the Assay workspace, `compare` accepts an optional `ComparisonPolicy`. The consumer SDK exposes the policy types only, and the CLI does not load a policy. A policy has an identity (`id`, `version`, optional `settings`) and three optional methods. Project scoring stays in the project; Assay computes no statistics, only counts, deltas, overlap, and coverage.

- `acceptScorerDifference(difference)` is asked only when the sides' evaluator or scorer attribution differs or is unknown. Without an acceptance, no label is given and the report makes no system-change claim. An acceptance and its reason are reported, and the flag becomes a note.
- `metric(context)` returns the direction of improvement for an aggregate metric, or "not comparable" with a reason.
- `criterion(context)` returns `improved`, `regressed`, or `unchanged` for a criterion on a case, or "not comparable" with a reason.

Each question carries what the policy needs to read the two sides. A `SideContext` (`baseline` and `candidate` in `acceptScorerDifference`; `baselineSide` and `candidateSide` in `metric` and `criterion`) names the assessment, its evaluator, scorer attribution, expectation version, and settings, and the run it belongs to: `run: { identity, stored }`, the run's logical identity (the same string for every assessment of one run) and whether its record is in the store. Every question also carries `sameRun: boolean`, the one answer compare itself uses for its dataset and warning rules: both sides are assessments of one stored run, the same version of it read on both, whether they name the same arm or different arms. It is never true when the run is not stored, even if both sides name it. A policy can use it to read two assessments of one run as scored by one process; compare's own gate on scorers is unchanged and still asks the policy only where the sides' evaluator or scorer attribution differs or is unknown. A policy that reads none of these fields is unaffected.

Assay calls `criterion` and `metric` only where every condition in [When a label appears](#when-a-label-appears) holds. Anything else is unlabelled and says why.
