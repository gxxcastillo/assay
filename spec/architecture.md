# Architecture

## System shape

Assay presents a library and CLI over a small evidence model. Existing project integrations produce run evidence and assessments. A local record store preserves and retrieves those records and references artifacts. Comparison operates on recorded evidence and invokes project-specific comparison rules where needed.

```mermaid
flowchart TD
    accTitle: How Assay records and reads eval evidence
    accDescr: Import reads existing evidence through the adapter. Run first delegates execution, then imports the files it produced. The report commands read the same local store.

    run["assay run"] -->|delegates through adapter| tools
    importCmd["assay import"] --> translate

    subgraph project["Project-owned adapter and eval tools"]
        tools["Runner and scoring tools"] --> files["Saved outputs and judgments"]
        files --> translate["Adapter translates saved evidence"]
    end

    translate --> store[("Assay's local SQLite store")]
    store --> reports["assay list · assay show · assay compare"]
```

The integration can also publish results after a runner was invoked directly. Assay owns its evidence schema and its store (decided 2026-11-12, see [decisions](decisions.md)); the evidence concepts stay small.

## Responsibility boundaries

Assay handles evidence identity, record validation, provenance presentation, history queries, assessment relationships, comparison coverage, and artifact references. It does not infer missing provenance or reinterpret project-specific output structures.

Projects own input construction, execution semantics, output interpretation, scoring, protocol restrictions, and acceptance criteria. Integration code translates those concepts into Assay records and connects shared reports to domain-specific evidence or review interfaces.

Reading imported scores requires access to their records. It does not require access to the answer key. The project checks permission before its integration reads protected expectations for a new assessment.

A delegated `run` operation may validate configuration, call an existing runner, and record the resulting evidence. That does not require Assay to control each model call, retry, worker, or budget. Ownership of cancellation and partial-result capture must be explicit in an integration rather than assumed by the command name.

Assessment code can be deterministic, model-based, or human-driven. The common requirement is traceable evidence and judgment, not one evaluator implementation. Shared comparison calculations remain reproducible given the same records and comparison policy; producing those records may involve nondeterministic systems.

## Persistence and recovery

Completed evidence and prior assessments remain available under their original identities. Reimporting the same evidence is idempotent. Conflicting content is stored as another version, and the first version is the default. Exact-version references distinguish the output a scorer judged from another stored version of the same output. Active execution status can change separately from completed records. Reading history does not resume an interrupted run, and reassessment does not authorize rerunning the system under test.

Assay uses one local SQLite file per project through Bun's `bun:sqlite`, behind a store interface. Imports commit records and their relationships together, and concurrent writers wait for a bounded time. The [store guide](../docs/store.md) defines location, migration, access restriction, and deletion behavior.

Projects usually retain their own artifact bytes. Assay records their locations and digests so it can verify the bytes before use. A digest identifies content but does not retain or anonymize it. Hosted destination permission is checked before adapter dispatch and on hosted export requests. Any network calls belong to the adapter. Assay has no hosted export transport.

## AI and agent integration

The core is deterministic code. A future agent skill could explain suite discovery, validation, execution, result inspection, and evidence-based reporting through the same interface people use.

Model execution initially remains with project integrations. Optional AI judges can create assessments, provided their inputs, model, prompt, configuration, and available usage and cost are recorded. An AI summary is a derived interpretation linked to evidence, not a replacement for the underlying assessment.

An MCP server, built-in model clients, automatic failure clustering, and automatic case generation are possible extensions without demonstrated need for the initial scope.

## Third-party boundary

Braintrust, MLflow, Langfuse, and Promptfoo were evaluated as candidates to supply tracking, storage, and comparison. None is adopted or wrapped, and Assay does not support interchangeable backends (decided 2026-11-12). A mature SDK or UI does not establish that a platform's data model fits saved-output reassessment or a project's domain protocols, and each candidate left identity, content digests, origin, and policy-aware comparison to Assay. See [decisions](decisions.md) for the reasoning and the conditions for reopening it.
