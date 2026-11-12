# API boundaries and integration examples

All interfaces below are sketches. They describe responsibilities and user expectations, not stable signatures, a package layout, or implemented commands.

## Shared library boundary

Candidate operations are:

```text
recordRun(evidence)                     -> run reference
recordAssessment(run, assessment)       -> assessment reference
listRuns(filter)                       -> run summaries
readRun(run)                           -> evidence and assessment references
compare(baseline, candidate, policy)    -> comparison report
exportEvidence(selection, destination) -> portable evidence bundle
```

Recording an assessment identifies the exact output artifacts and expectations it used. Comparison selects assessment references rather than silently choosing an arbitrary score attached to a run. An export may report unavailable external artifacts rather than claim a self-contained bundle.

Whether import is part of `recordRun` or a separate operation is open. An imported run can have incomplete provenance, but carries that limitation. Reimporting the same source observation must not create a second execution or repetition (see [persistence](architecture.md#persistence-and-recovery)); the identity scheme and conflict handling are still to be defined before this interface becomes a contract.

## Project integration boundary

An integration may expose three independent capabilities:

```text
execute(project configuration)             -> existing-run evidence
assess(saved evidence, assessment settings) -> assessment evidence
comparePolicy(assessment context)          -> metric and protocol interpretation
```

An integration does not need all three. Import-only support is useful. An integration also declares, for each capability it offers, whether the operation can spend money (so Assay can require explicit authorization before dispatch, including for AI judges), whether it can capture evidence incrementally or only at the end of a successful run, and which execution origins (live, mock, replay) its evidence can carry. Where an integration cannot honor a project's spend controls, `run` and model-based `rescore` are refused rather than run uncapped. Partial-work preservation is a property of the integration, not of the `run` command name. Assessment may operate on a whole collection rather than a single case. The shared library does not import a project's provider types, task-name union, database models, or truth store.

Permission to reassess and access to protected expectations remain with the project. Integration checks happen before invoking the scorer or reading restricted labels. Plain imported scores can still be viewed without access to their answer key.

The transport could be an in-process TypeScript interface or a subprocess contract. Bun/TypeScript fits the current consumer repositories, but language and process boundaries are not decided. Subprocess execution has isolation benefits and more serialization and error-handling cost; an in-process library is simpler for shared types and couples runtime dependencies.

## Candidate CLI experience

```sh
assay list --project sobremesa --suite historian
assay show <run-id>
assay run historian --config candidate
assay compare --baseline <assessment-id> --candidate <assessment-id>
assay rescore <run-id> --evaluator <evaluator-ref>
```

`run` delegates to the selected integration. `rescore` requests a new assessment of saved evidence and may be rejected by protocol or missing artifacts. “Offline rescoring” means no rerun of the system under test; a model judge would still need network access and possibly spend authorization.

Convenient suite names resolve within an explicit project or current project configuration. Human-readable output and structured output for agents are desirable. Registration, discovery, filtering, exit codes, and exact flags remain unresolved. No command implicitly authorizes paid calls or bypasses existing runner controls.

## Sobremesa: corrected extraction scoring

An existing Scribe runner evaluates baseline and candidate configurations. Its integration records their actual outputs, case identities, effective configuration, available call evidence and costs, and original scoring assessments.

Sobremesa's newer evaluation framework groups several arms in one experiment, with trials keyed by scenario, arm, and repetition and evaluations attached to individual trials; it also records whether each call was live, mock, or replay, and persists calls incrementally. Its integration maps one experiment to Assay evidence so that each arm resolves to its own configuration and population, with the source identities preserved, and so that baseline and candidate can be selected as separate comparison sides. Its older Scribe runner writes results only when a run completes and can run uncapped by default; surfacing partial evidence or enforcing spend authorization for that path requires adapter work, which delegation alone does not supply.

If a matcher bug is corrected, the project scorer can assess the saved extractions against the selected expectations. Assay records another assessment with the corrected scorer identity and provenance. Both baseline and candidate are assessed under the same corrected rules before claiming a model improvement. The original scores remain available for explaining the correction.

Historian answer rubrics can additionally receive human or AI assessments. Family-scoped source material remains under the project's data-access rules. Existing call controls need not be replaced.

## Pho: face evaluation and threshold analysis

A face runner records candidate identity, fixture and split identities, protocol context, and the predictions or other artifacts it actually retains. Assay can index the report and compare its project-defined safety and coverage metrics without owning model inference or face labels.

On an exploratory or calibration dataset, a threshold change can be assessed from saved evidence only if that evidence contains everything required. Pho's current calibration report persists threshold metrics and diagnostics, not the underlying predictions, and its locked evaluation reuses an existing frozen report; so today Assay can index and compare these reports and refuse unsupported reassessment, while a permitted reassessment would first need the runner to retain additional evidence. A threshold that changes candidate generation, state transitions, or collection-level grouping may require another execution rather than rescoring final predictions.

Pho's existing locked-evaluation protocol freezes candidate selection and constrains use of held-out truth. A generic Assay `rescore` does not reopen that protocol. A permitted scorer correction requires the project's explicit protocol treatment and remains distinguishable from fresh held-out evidence.

The domain UI continues to render faces, photo groups, and adjudication controls. Assay links to or exports appropriate artifacts rather than replacing that interface.

## Ossa: prospective tool-reliability evaluation

A future Ossa integration could record a scenario's expected tool behavior, observed calls and outcomes, and project-owned correctness judgments. It could compare failures across configurations using the same evidence interface.

This is an illustrative consumer, not a verified existing evaluation suite or a requirement for conversation orchestration, sandboxing, or new model execution support.
