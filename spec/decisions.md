# Decisions and tradeoffs

**Backend decided 2026-11-12: build a small custom library and CLI** (see below). [Interface boundaries](interfaces.md) links to the shipped contracts. This page records the design decisions and the choices still open.

## Build, adopt, or wrap

**Decided 2026-11-12: build.** Assay is a small local library and CLI over its own record store, with one adapter per project. No third-party backend is adopted or wrapped, and no backend-agnostic layer or second backend is planned.

Reasoning. Every candidate read below leaves Assay owning import identity and no-op reimport, artifact content identity and availability states, origin and warnings, policy-free comparison, and the per-project adapters. Adopting or wrapping would replace only storage, query, and a UI this specification does not want, and would add a runtime or account and a mapping layer. The hosted candidates also cannot keep the private corpus in place outside Enterprise plans. No candidate passes both the large-private-artifact criterion and the reimport criterion. A probe of the riskiest parts of the custom path against real evidence from an agent project and a vision project found no blocker: folded call counts and cost matched the agent project's summaries, a natural observation key was unique, reimport was a no-op and an altered copy was kept as a conflict, all artifact availability states were distinguishable, and the whole corpus imported in well under a second.

Limits of the evidence. The candidates were read from documentation, not run, so the decision rests on the argument above, not on measured failures. The probe did not exercise reassessment through a project scorer, the comparison policy hook, export, or replay lineage. Reopen the decision if comparison or export proves much larger than expected, if a UI or multi-user review becomes a real need, or if a candidate adds non-Enterprise external artifact references with upsert-style ingestion (Langfuse) or a documented write API, import schema, and 1.0 release (Promptfoo). The record contract should stay backend-independent and the store behind a narrow interface so the choice stays reversible.

The shortlist considered was:

- **Braintrust:** a candidate for the agent-evaluation workflow and TypeScript integration. As of 2026-11-12 its [documentation](https://docs.braintrust.dev/evaluate/run-in-code.md) describes experiments as immutable snapshots that record inputs, outputs, scores, and metadata, and versioned datasets. It is hosted by default; keeping data in the customer's cloud (bring-your-own-cloud) and referencing external attachments are Enterprise features. Re-scoring existing outputs without rerunning the task and Bun support are not stated.
- **MLflow:** a candidate for general experiment tracking across agents and vision. As of 2026-11-12 its [documentation](https://mlflow.org/docs/latest/ml/tracking/) describes a local server with a SQLite store and no account, runs with params, metrics, tags, and artifacts, and re-evaluation of saved traces without rerunning the application. Its primary SDK is Python; the TypeScript SDK documented covers tracing only, so other logging goes through REST. Bun support, referencing external artifacts without copying, artifact content hashes, and a general export are not stated. The "code versions" capability has not been checked.
- **Langfuse** and **Promptfoo** (second documentation pass, 2026-11-12): Langfuse needs six services to self-host, duplicates re-sent traces, and references external artifacts only on Enterprise plans. Promptfoo has no documented write API or import schema, models the eval rather than the observation, and is pre-1.0.
- **A small custom library and CLI:** chosen, as above.

The documentation did not establish that a candidate could supply idempotent reimports, content-addressed external artifacts, and evidence-based comparison together. Recheck current plan limits and pricing if the decision is reopened.

The comparison used the same existing evidence from both projects and asked:

- Can saved outputs be recorded and reassessed without rerunning the system under test?
- Can prior assessments and human judgments remain recoverable after corrections?
- Can case overlap, incomplete coverage, and meaningful project-specific regressions be inspected?
- Can large private artifacts stay in appropriate locations with reliable identities and export?
- How much integration, ongoing operation, and dependency maintenance does the choice introduce?
- Does adoption remove more custom machinery than it adds?

## Assay packages used by consumer repositories

**Decided 2026-11-16:** Consumers link one package, `@assay/sdk`, from an Assay checkout. This replaced copying packages into each consumer and lets local edits take effect immediately. Adapters live in the consuming project and run as TypeScript in Assay's Bun process.

The link requires an Assay checkout and Bun registration in each development or CI environment. See the [adapter guide](../docs/adapters.md#using-assay-from-another-repository) for setup and SDK entry points. Registry publication remains open.

## One shared research-results format

**Decided 2026-12-04, replacing the earlier approach of adding no Assay API for research results:** Assay owns one versioned format that research scripts write, with its types, a strict reader and validator, artifact verification and the mapping into records ([format reference](../libs/results/README.md)). A project's adapter recognizes the source and declares what it accepts (protocols and suites, metrics, criteria, whether per-case results are allowed) and keeps its comparison policy; a project's script produces the files.

Reason: more than one consumer needs the same thing, a study's results imported per case or in totals with their files verified and refusals that do not leak private values. Two project-owned readers would duplicate the strictness, containment and redaction rules, where a fault is costly and easy to leave in one copy. The condition on this decision is that no project needs its own branch in the shared reader; it holds for a per-case study and for a totals-only test, which differ only in their declaration and in whether they list cases. If a later source needs such a branch, that project keeps its own reader.

## Adding to a recorded execution

**Decided 2026-12-09:** a manifest of the shared format may say that it adds to an execution, with an optional `addition` name in `research-results/1` ([addition rules](../libs/results/README.md#adding-to-a-recorded-execution)). Its source and its own files take names of their own under the same run; the run, the trials and their outputs keep theirs. Manifests without the field are read and mapped as before.

Reason: a study is often scored again after it was recorded. A second manifest under the same execution was a changed copy of the first, so the import reported conflicts on the source and its files although nothing disagreed, and a real disagreement could not be told from them. A new `executionId` would have recorded a second run, with the new scores on other trials than the earlier ones.

Consequences: the format version is unchanged, so a reader from before the field refuses an addition as `unknown_field` rather than as an unsupported version. The reader still sees one manifest at a time and never the store, so keeping an execution's manifests consistent is the producer's task ([the rules](../libs/results/README.md#adding-to-a-recorded-execution)). The two name prefixes of additions are reserved against every other kind of source. No record schema or adapter version changes.

## Data and execution choices

- Assay owns the [record format](../libs/records/README.md) and uses a private [SQLite store per project](../docs/store.md). A global index would need a cross-project discovery use case.
- Local storage is the default. An adapter may send evidence to a hosted destination that the user explicitly enables for the project, subject to the [data-handling requirements](requirements.md#evidence-expectations).
- External references avoid duplicating large or sensitive artifacts. Assay can delete its captured bytes and the user can remove the whole store. Individual records have exact-version references, so per-record deletion would need a redaction design that preserves those relationships.
- The project owns protocols, scheduling, retries, cancellation, and spend enforcement. Assay checks dispatch permission and records what the project returned. Comparisons report counts, overlap, coverage, and deltas. Statistical inference needs project-specific sampling and pairing assumptions.

## Open design choices

| Question | Tradeoff |
| --- | --- |
| How long should Assay retain evidence it holds? | Retention makes reassessment possible and extends the lifetime of a private copy. |
| How much source state should an import retain? | Commit and dirty-path metadata identify changes. Patches or source bundles could improve recovery, with privacy and size costs. |
| Does an experiment need a stored identity? | A question and grouping may suffice. A dedicated record would link hypotheses and decisions at the cost of additional bookkeeping. |
| Do review and decisions need dedicated records? | Assessments preserve judgments and amendments. Separate records could express adjudication or sign-off more clearly. |
| Would an agent skill improve use? | It could explain the existing workflow. Its content and packaging remain open. |
