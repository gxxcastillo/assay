# Requirements and scope

## Problem

Evaluation work spans different projects, runners, artifacts, and review conventions. It can be difficult to recover what produced a result, distinguish a model change from a scoring change, or inspect regressions without reconstructing an experiment by hand.

Assay's intended benefit is a consistent workflow for preserving and using that evidence. It is useful only if integration and maintenance cost less than the duplicated work it removes.

## Users and scope

The primary users are the developer conducting experiments and coding agents acting on the developer's instructions. Sobremesa and Pho provide the initial concrete requirements. Ossa is a potential consumer, not a reason to invent additional machinery.

The initial shape under consideration is a small library and CLI. It uses its own local store, with no third-party backend (decided 2026-11-12). A service or dashboard is not assumed.

## Supported workflows

### Recover an experiment

A user can list runs and inspect the question, configuration, source state, dataset identity, assessments, failures, and artifacts behind a result. Imported historical evidence remains useful even when some provenance is missing; the missing information is visible.

### Record decision-bearing measurements

Record evaluations and research measurements used to support, reject, or gate a product decision in Assay, including inconclusive results. Research scripts are in scope even when they do not change product code. Lifecycle tracking and the written interpretation remain in the consuming project's tracker and research write-up; they link to the recorded run and assessments.

Use an existing recording integration where available. A plan for a new research protocol identifies its recording path before execution. If no compatible source mapping exists, preserve the native results and scripts, and explicitly state the recording gap in the write-up rather than silently skipping it or claiming recording succeeded. Where the [research-results format](../libs/results/README.md) can describe the study, also write that file as part of the run: a missing project declaration then delays the import without losing what was captured. The write-up says the results are written but not imported. This rule applies forward; it does not require retrofitting historical runs.

Record the question, effective configuration and protocol, dataset and expectation identities, metrics and denominators, and available execution-time source provenance. Private detailed outputs and scripts may remain outside the store as referenced artifacts with digests; references do not guarantee retention. Missing historical provenance stays unknown. Changed populations or expectations remain visible and are not presented as like-for-like aggregate comparisons.

### Run through an existing integration

A user can invoke a project-owned runner through Assay and find its resulting evidence in the same history as imported runs. Existing runners remain usable directly. Standardizing the entry point does not initially require standardizing execution internals.

An integration states whether an operation can spend money. Assay requires explicit authorization from the user before dispatching such an operation, including AI judges, and refuses to dispatch when the runner cannot honor the spend controls the project already requires.

### Compare baseline and candidate

A user can identify the assessments being compared, see overlapping and unmatched cases, inspect improvements and regressions, and follow results to their underlying evidence. Aggregate scores include their population and assessment coverage. Project-specific acceptance rules remain recognizable rather than being reduced to a universal quality score.

### Reassess saved evidence

A corrected scorer, changed expectations, or additional human review can produce another assessment without overwriting the original execution or prior judgments. This is possible only when the required evidence is available and the project's protocol permits the operation.

An assessment is not necessarily free or deterministic: an AI judge may incur cost and produce varying judgments. Reassessment does not implicitly rerun the system under test.

### Preserve incomplete work

An interrupted or failed execution can retain completed outputs and known errors. Incomplete coverage, skipped cases, missing metrics, and uncertain paid-call outcomes remain distinguishable. Unknown cost is not reported as zero, and execution failures are not silently excluded from an apparent success rate.

How much survives depends on the runner: some persist incrementally, others only write results at the end of a successful run. Each integration states which it provides; where a runner cannot preserve partial work, Assay reports that rather than implying the evidence exists.

## Evidence expectations

Useful provenance includes the project and suite, exact effective configuration, code revision and relevant uncommitted changes, dataset and case identities, model or algorithm identity where applicable, and assessment implementation and expectation versions.

Execution origin is part of the evidence: whether outputs came from live calls, mocks, canned responses, or replay of earlier observations. Replayed or reused outputs carry a link to the observation they came from, and are not counted as new independent repetitions or new provider spend. Project-defined warnings that results are not evidence about the system (for example, a draft expectation set that has not been signed off) travel with the run and appear wherever its results are shown or compared.

The record distinguishes what is captured, referenced, unavailable, changed, or unknown. A commit hash with a dirty flag does not recover uncommitted code. A dataset hash identifies content but does not preserve it. An external reference does not guarantee the referenced bytes will remain available or unchanged.

Artifacts may include text, structured outputs, traces, images, embeddings, and reports. Recording an experiment should not require copying a photo library or uploading private family records. Retention, export, and data-location behavior should be understandable before an integration is used.

Minimum data-handling constraints, which hold whichever storage option is chosen:

- Assay does not send evidence, including prompts, outputs, embeddings, paths, and metadata derived from private photo or family data, to a hosted service or AI judge unless the user has explicitly enabled that destination for that project. The default is to keep evidence where the project keeps it.
- Private media is referenced rather than copied by default; copying it is an explicit choice.
- Any copy Assay makes can be inspected and deleted by the user, and deleting it does not silently alter the meaning of remaining records: affected evidence is shown as deleted.
- A project's access restrictions apply to inspecting and exporting its evidence, not only to assessing it.

## Success criteria

The design is meaningful if existing Sobremesa and Pho results can demonstrate the following without replacing their evaluators:

- Recover a baseline and candidate with enough context to understand their differences (Sobremesa and Pho).
- Inspect case-level changes and identify incomplete or incompatible comparisons (Sobremesa and Pho).
- Preserve previous assessments while adding a permitted revised assessment of saved outputs. The demonstration is a Sobremesa corrected-scorer reassessment of saved extractions. For Pho, the criterion is met either by a reassessment of retained evidence that its protocol permits, or by Assay correctly refusing a reassessment that the protocol or the retained evidence does not permit. Pho's current calibration and locked-evaluation reports retain threshold metrics and diagnostics rather than the underlying predictions, so Pho is not required to retain predictions for this project (decided 2026-11-12). Pho's demonstration is indexing, comparing, and correctly refusing; a permitted Pho reassessment is shown only if the evidence it already retains supports one.
- Link results to available source artifacts and explain missing evidence (Sobremesa and Pho).
- Use a consistent human and agent interface without duplicating project execution logic.

These are behavioral criteria, not an implementation plan or a commitment to migrate every historical run.

## Non-goals at this stage

- Universal dataset schemas, scorers, acceptance thresholds, or statistical tests.
- Replacing project-specific fixture authoring, photo review, or agent-debugging interfaces.
- A new model-provider abstraction or mandatory tracing instrumentation.
- Shared scheduling, distributed workers, retry policy, or budget enforcement.
- An autonomous experiment agent or automatic approval of product changes.
- A centralized hosted service, collaboration platform, or custom dashboard.
- Rewriting existing runners or bulk-migrating historical stores.
- Guaranteeing identical reruns of stochastic models or externally changing services.

An execution or assessment integration may already provide some of these capabilities; Assay can record them without assuming ownership.
