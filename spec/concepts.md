# Core concepts

The following vocabulary describes relationships rather than a fixed database schema. Separate concepts need not become separate tables, files, or public classes.

## Project, suite, and experiment

A **project** identifies the application whose behavior is being evaluated. A **suite** identifies a project-owned collection or protocol, such as Historian answer quality or a face-matching benchmark.

An **experiment** expresses a question and groups relevant configurations and runs. It may be as lightweight as a named grouping. Whether it needs an independent stored record is unresolved.

A **configuration** describes a candidate under test: prompts, models, algorithm parameters, or other effective settings. A friendly name alone is insufficient to establish what was tested.

## Dataset snapshot and case

A **dataset snapshot** identifies the version of inputs used. Expected outcomes may be versioned separately so a scoring correction does not imply that execution inputs changed. Membership, case content, and labels are distinct provenance concerns even if a project versions them together.

A **case** is a project-defined evaluation unit. It might be a message, conversation, image pair, or an entire photo collection. Assay does not assume cases execute independently: grouping and identity pipelines may depend on collection context or ordered arrivals.

Stable case identifiers support alignment within a suite. Matching identifiers are not proof of equal inputs; content identity and the relevant dataset context also matter. Project and suite scope prevent accidental matches between unrelated cases.

## Run and trial

A **run** records an execution, including its input references, provenance, outputs, errors, completion state, and execution origin (live, mock, or replay). Importing an existing execution does not mean it was executed again. A run that Assay delegated to the project's own runner is stored as the same evidence an import of its files would be, with the delegation (mode, how the runner ended, the grounds the gate allowed it on) recorded beside it; a replay links each trial to the observation it replays and is not an independent repetition. A project's native experiment may cover several configurations at once, as Sobremesa's does with multiple arms over the same scenarios; the mapping to Assay runs then preserves the source experiment, arm, scenario, and repetition identities so each configuration's observations can be selected separately.

A **trial** represents a repeated execution for a case when the runner exposes that granularity. A run may instead produce a collection-level output with case projections. Trial IDs identify actual observations; retries are not automatically independent repetitions.

Seeds, ordering, retry history, and shared context are useful when available. Trial number alone does not establish that observations from two runs are statistically paired.

## Artifact

An **artifact** is preserved content or a reference to it, with enough identity and type information to interpret the reference. Examples include predictions, raw responses, a report, an image, or a source snapshot.

Completed evidence is treated as immutable. Corrections create additional records or artifacts with explicit relationships to the originals. A reference to external content is verified against its recorded content identity before the content is used for reassessment or exported as original evidence. Missing, changed, and unverifiable content are distinguished; changed bytes are new evidence with a new identity and never stand in for the original. This describes history semantics, not a requirement for a particular storage technology. Lifecycle progress can be mutable while execution is active; retention and deliberate deletion remain possible.

## Assessment and review

An **assessment** applies an identified evaluator to saved evidence and a particular set of expectations and settings. It records which outputs it assessed, evaluator provenance, metrics, criteria, errors, and coverage. A changed scorer or threshold produces a distinct assessment rather than editing a prior score.

Metrics retain their names, units, aggregation meaning, and any known direction of improvement. Missing, inapplicable, failed, and unevaluated results are distinguishable. A lower latency and a higher recall do not share the same direction of improvement.

**Human review** records a person's judgments with reviewer identity and the evidence and criteria reviewed. Review amendments preserve prior judgments. AI judgments are identified separately, with model and prompt provenance; they are not represented as human sign-off. Whether reviews are assessment records or a separate linked record type is open.

## Comparison

A **comparison** names its baseline and candidate assessments explicitly. Each side resolves to one configuration and an explicit population of observations and judgments. “Latest” or “previous” may be convenient selectors, but the resolved identities, together with the comparison policy identity and settings used, belong in the report so it remains interpretable later.

Without a project comparison policy or sufficient comparability evidence, a comparison still reports what it can: matched, changed-input, unmatched, failed, and unassessed populations with their denominators. It does not label results as improvements or regressions, or as acceptable, when input identity or metric direction is unknown. A label, per case, per criterion, or per aggregate metric, appears only when a policy exists, input equivalence is established, and both sides were assessed completely and comparably (every independent repetition completed and assessed, in equal number, with its evidence intact; a verdict from every repetition on both sides for a criterion, and every criterion labelled for a case to be labelled; one declared direction of improvement for a metric); a comparison flagged incomparable, or whose evidence as a whole is incomplete or in conflict, carries no label anywhere, and every withheld label states its reason.

Comparability includes input identity, dataset context, expectation and scorer versions, configuration differences, repetitions, and coverage. Different scorers may be compared to inspect a scoring change, but that is not presented as evidence that the underlying system improved.

Coverage is counted by state, and no state stands in for another or for zero. **Judged**: a criterion has a verdict, passed or not met; a verdict of not met is a result, not a gap. **Missing**: a result the population should hold is absent. **Inapplicable**: recorded as not applying. **Failed**: an attempt produced no result, whether an observation that failed or was interrupted or a criterion whose evaluation errored. **Unevaluated**: recorded as not yet evaluated. **Pending review**: an assessed unit that still holds an unevaluated criterion. **Uncomputable**: a metric recorded as not computable, which is not zero and yields no delta. **Unavailable**: the source retains no data of that kind, such as per-case results in an aggregate-only source; this is a stated limit, not an error. Population units (expected, observed, assessed, unassessed, reused) are counted against explicit denominators.

Cases are paired by case key and scenario digest. The same key and digest is a match; different digests are a changed input only where the adapter declares that its digest covers input alone, and otherwise a changed scenario identity whose input equivalence is unknown; a key with no known digest on both sides matches by id only, which is not evidence of the same input. Repetition numbers never pair observations: each side's repetitions of a case are counted together, and a reused or replayed observation adds no independent repetition. A conflicting stored version of an observation is never another execution; the first-stored version is read unless the caller selects another, and the conflict is flagged.

A comparison is flagged, as a warning and not an error, when it is incomparable (different suites, declared contexts or protocols, evaluators or scorer attribution, or review coverage, as when human review is applied on one side and still pending on the other; and, where cases cannot be paired, different datasets or expectation versions. Where cases are paired, a different dataset, expectation version, or expectation digest is decided case by case: the comparison is incomplete, and the case it affects is not labelled), or incomplete (no per-case data, units pending review, unassessed or failed, uncomputable metrics, metrics declared with different directions, trials outside the assessment's scope, conflicting versions). It still reports what it can. A difference in scorer attribution is stated as possibly reflecting the scorer change; it is not presented as an improvement unless the project's policy explicitly accepts that comparison.

Comparison can expose exact overlap and limitations without declaring the runs universally compatible or incompatible. Project rules determine acceptance and whether particular metrics can be compared. Statistical uncertainty is reported only when a defined method fits the observation structure; repeated LLM trials and correlated image pairs are not automatically independent samples.

## Protocol and decision

A **protocol** captures project-owned restrictions such as calibration versus held-out evaluation, frozen candidate selection, or limits on repeated assessment. Assay does not grant access to held-out truth or permission to tune against it.

A **decision** is an optional human conclusion supported by named runs and assessments. Recording “adopt candidate” is separate from calculating scores and does not itself deploy a model or change a project's configuration. A dedicated decision-record API is unresolved.
