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

Small records and large artifacts may have different storage arrangements. External files can remain project-managed, but references carry content identity where available and availability failures are explicit. Export preserves evidence relationships as well as aggregate metrics, and states which artifacts are not available instead of claiming a self-contained bundle.

The store is local and custom (decided 2026-11-12): SQLite through `bun:sqlite`, one file per project, behind a narrow interface that does not expose the engine. The answers to the persistence questions, as built:

- **Location.** `$XDG_DATA_HOME/assay/projects/<project>/store.sqlite`, or `~/.local/share/assay/projects/<project>/store.sqlite` when that variable is unset. Directories are created owner-only (0700) and files 0600. A default location that would fall inside a git repository or the memory vault is refused; an explicit path overrides the default, for tests. There is no global index.
- **Atomicity and idempotence.** An import is one transaction, so an interrupted or refused import leaves no records and no relationships. Every reference to another record's exact version must resolve inside the transaction. Repeating an import is a no-op; the same identity with different content is stored beside the first version and reported, and the first-stored version is the default read. Physical locations and import attempts are kept as provenance (`sightings`) and take no part in identity.
- **Concurrent writers** are serialized by the database write lock. A writer waits up to a bounded time (5 s by default) and then fails with an explicit busy error, having written nothing; because imports are idempotent the caller can retry. Readers are not blocked by a writer.
- **Schema evolution.** The store records its schema version in the file and refuses to open a file from a version this build does not read, newer or older, with a message that says which, before changing it. Version 2 added the deletion marks and hosted-destination opt-ins beside the unchanged records; a version 1 store is upgraded in place, in one transaction, the first time a handle that may write opens it, and a handle that must not write refuses it and says so. There is no other migration.
- **Active runs.** The status of a run still in progress is a mutable record separate from the immutable run record; storing the completed run record ends the status, and a later status update is refused.
- **Reassessment attempts.** A reassessment is stored like an import: one atomic batch of evaluations and an assessment that link to a `source` record. That record's `attempt.operation` names the operation, the assessment it started from, the dispatch gate's decision and grounds, the artifacts verified, and any usage. Only allowed dispatches leave one, its digest covers what was done and what came out, and the original assessment and its evaluations are never changed.
- **Access restriction.** A project can be marked restricted in its store with a stated reason. Every read of evidence refuses while the mark is set and says why; export calls the same check first, so a restricted project's evidence cannot be exported to a file or toward a hosted destination. The mark guards against accidental exposure through Assay, not against a person with access to the file.
- **Retention and deletion.** Assay owns two kinds of copy: the records in the project's store, and captured artifact bytes in the copy area beside it (`<store file>.captured`). Everything else is referenced, and Assay never deletes it. A captured copy can be deleted by the user; the deletion is a mark in the store beside the immutable artifact record, so no other record is rewritten, and the artifact is reported as `deleted` everywhere (distinct from missing or changed). A comparison treats evidence resting on a deleted copy as unavailable and withholds the labels that rest on it. Individual stored records are not deletable; the user deletes the store's copy of a project's evidence by deleting the project's store. See [export and data controls as built](interfaces.md#export-and-data-controls-as-built).
- **Hosted destinations.** Opt-in is per project and per destination name, off by default, held in the store and shown by `show`; the dispatch gate and export read it. Only the gate exists: there is no network code, so an enabled destination still sends nothing.

No service or garbage-collection policy has been selected.

Private data such as photos and personal records makes data location and retention material design concerns. Local-first is the default behavior. Fully offline operation is not required (decided 2026-11-12); the store has no network code, and a hosted destination would need explicit per-project opt-in under the data-handling constraints in [requirements](requirements.md#evidence-expectations). Hashing private content is not anonymization, and project-owned access restrictions continue to apply.

## AI and agent integration

The proposed core is ordinary deterministic code. An agent skill could explain suite discovery, validation, execution, result inspection, and evidence-based reporting. It would guide agents using the same interface as people; it would not embed an autonomous agent in Assay. No skill is implemented by this specification.

Model execution initially remains with project integrations. Optional AI judges can create assessments, provided their inputs, model, prompt, configuration, and available usage and cost are recorded. An AI summary is a derived interpretation linked to evidence, not a replacement for the underlying assessment.

An MCP server, built-in model clients, automatic failure clustering, and automatic case generation are possible extensions without demonstrated need for the initial scope.

## Third-party boundary

Braintrust, MLflow, Langfuse, and Promptfoo were evaluated as candidates to supply tracking, storage, and comparison. None is adopted or wrapped, and Assay does not support interchangeable backends (decided 2026-11-12). A mature SDK or UI does not establish that a platform's data model fits saved-output reassessment or a project's domain protocols, and each candidate left identity, content digests, origin, and policy-aware comparison to Assay. See [decisions](decisions.md) for the reasoning and the conditions for reopening it.
