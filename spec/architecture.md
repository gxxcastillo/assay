# Architecture

## Candidate shape

Assay presents a library and CLI over a small evidence model. Existing project integrations produce run evidence and assessments. A local record store preserves and retrieves those records and references artifacts. Comparison operates on recorded evidence and invokes project-specific comparison rules where needed.

Conceptually:

```text
Developer or coding agent
          |
     Assay CLI / library
          |
     Evidence and comparison operations ---- local record store
          |
     Project integration
          |
     Existing runner / scorer / review tools
```

The integration can also publish results after a runner was invoked directly. Assay owns its evidence schema and its store (decided 2026-11-12, see [decisions](decisions.md)); the evidence concepts stay small.

## Responsibility boundaries

Assay handles evidence identity, record validation, provenance presentation, history queries, assessment relationships, comparison coverage, and artifact references. It does not infer missing provenance or reinterpret project-specific output structures.

Projects own input construction, execution semantics, output interpretation, scoring, protocol restrictions, and acceptance criteria. Integration code translates those concepts into Assay records and connects shared reports to domain-specific evidence or review interfaces.

A delegated `run` operation may validate configuration, call an existing runner, and record the resulting evidence. That does not require Assay to control each model call, retry, worker, or budget. Ownership of cancellation and partial-result capture must be explicit in an integration rather than assumed by the command name.

Assessment code can be deterministic, model-based, or human-driven. The common requirement is traceable evidence and judgment, not one evaluator implementation. Shared comparison calculations remain reproducible given the same records and comparison policy; producing those records may involve nondeterministic systems.

## Persistence and recovery

The intended history preserves completed evidence and previous assessments. Active execution status is separate from immutable outputs. An interrupted run can be inspected without silently being resumed; reading history or reassessing outputs does not authorize new model execution.

Importing the same source observation again does not create another execution, an additional independent repetition, or additional cost. Source identity is part of the imported record. Content that conflicts with an existing source identity is reported as a conflict and kept alongside the prior evidence rather than overwriting or merging into it. This also covers a run published by an integration and later imported from the runner's own files. The deduplication mechanism follows the storage choice.

Small records and large artifacts may have different storage arrangements. External files can remain project-managed, but references carry content identity where available and availability failures are explicit. Export should preserve evidence relationships as well as aggregate metrics.

The store is local and custom (decided 2026-11-12); it is leaning towards SQLite through `bun:sqlite`. No service, database schema, global data directory, locking scheme, or garbage-collection policy has been selected. Atomicity, concurrent writers, import deduplication, and schema evolution need concrete answers in the first milestone.

Private photo and family data make data location and retention material design concerns. Local-first is the default behavior. Fully offline operation is not required (decided 2026-11-12); the store has no network code, and a hosted destination would need explicit per-project opt-in under the data-handling constraints in [requirements](requirements.md#evidence-expectations). Hashing private content is not anonymization, and project-owned access restrictions continue to apply.

## AI and agent integration

The proposed core is ordinary deterministic code. An agent skill could explain suite discovery, validation, execution, result inspection, and evidence-based reporting. It would guide agents using the same interface as people; it would not embed an autonomous agent in Assay. No skill is implemented by this specification.

Model execution initially remains with project integrations. Optional AI judges can create assessments, provided their inputs, model, prompt, configuration, and available usage and cost are recorded. An AI summary is a derived interpretation linked to evidence, not a replacement for the underlying assessment.

An MCP server, built-in model clients, automatic failure clustering, and automatic case generation are possible extensions without demonstrated need for the initial scope.

## Third-party boundary

Braintrust, MLflow, Langfuse, and Promptfoo were evaluated as candidates to supply tracking, storage, and comparison. None is adopted or wrapped, and Assay does not support interchangeable backends (decided 2026-11-12). A mature SDK or UI does not establish that a platform's data model fits saved-output reassessment or Pho's domain protocols, and each candidate left identity, content digests, origin, and policy-aware comparison to Assay. See [decisions](decisions.md) for the reasoning and the conditions for reopening it.
