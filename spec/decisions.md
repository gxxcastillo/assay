# Unresolved decisions and tradeoffs

**Backend decided 2026-11-12: build a small custom library and CLI** (see below). The public API, record shapes, and the other choices below remain draft, not hidden commitments or an implementation plan.

## Build, adopt, or wrap

**Decided 2026-11-12: build.** Assay is a small local library and CLI over its own record store, with one adapter per project. No third-party backend is adopted or wrapped, and no backend-agnostic layer or second backend is planned.

Reasoning. Every candidate read below leaves Assay owning import identity and no-op reimport, artifact content identity and availability states, origin and warnings, policy-free comparison, and the per-project adapters. Adopting or wrapping would replace only storage, query, and a UI this specification does not want, and would add a runtime or account and a mapping layer. The hosted candidates also cannot keep the private corpus in place outside Enterprise plans. No candidate passes both the large-private-artifact criterion and the reimport criterion. A probe of the riskiest parts of the custom path against real evidence from an agent project and a vision project found no blocker: folded call counts and cost matched the agent project's summaries, a natural observation key was unique, reimport was a no-op and an altered copy was kept as a conflict, all artifact availability states were distinguishable, and the whole corpus imported in well under a second.

Limits of the evidence. The candidates were read from documentation, not run, so the decision rests on the argument above, not on measured failures. The probe did not exercise reassessment through a project scorer, the comparison policy hook, export, or replay lineage. Reopen the decision if comparison or export proves much larger than expected, if a UI or multi-user review becomes a real need, or if a candidate adds non-Enterprise external artifact references with upsert-style ingestion (Langfuse) or a documented write API, import schema, and 1.0 release (Promptfoo). The record contract should stay backend-independent and the store behind a narrow interface so the choice stays reversible.

The shortlist considered was:

- **Braintrust:** a candidate for the agent-evaluation workflow and TypeScript integration. As of 2026-11-12 its [documentation](https://docs.braintrust.dev/evaluate/run-in-code.md) describes experiments as immutable snapshots that record inputs, outputs, scores, and metadata, and versioned datasets. It is hosted by default; keeping data in the customer's cloud (bring-your-own-cloud) and referencing external attachments are Enterprise features. Re-scoring existing outputs without rerunning the task and Bun support are not stated.
- **MLflow:** a candidate for general experiment tracking across agents and vision. As of 2026-11-12 its [documentation](https://mlflow.org/docs/latest/ml/tracking/) describes a local server with a SQLite store and no account, runs with params, metrics, tags, and artifacts, and re-evaluation of saved traces without rerunning the application. Its primary SDK is Python; the TypeScript SDK documented covers tracing only, so other logging goes through REST. Bun support, referencing external artifacts without copying, artifact content hashes, and a general export are not stated. The "code versions" capability has not been checked.
- **Langfuse** and **Promptfoo** (second documentation pass, 2026-11-12): Langfuse needs six services to self-host, duplicates re-sent traces, and references external artifacts only on Enterprise plans. Promptfoo has no documented write API or import schema, models the eval rather than the observation, and is pre-1.0.
- **A small custom library and CLI:** chosen, as above.

These findings come from documentation only, not from hands-on use with representative artifacts, and neither platform has been shown to satisfy the complete specification. Neither one's documentation describes a no-op reimport, content-addressed external artifacts, or comparison that withholds improvement claims; any adoption option would likely still need an Assay layer for those. Pricing and plan limits change and must be rechecked before selection.

The comparison used the same existing evidence from both projects and asked:

- Can saved outputs be recorded and reassessed without rerunning the system under test?
- Can prior assessments and human judgments remain recoverable after corrections?
- Can case overlap, incomplete coverage, and meaningful project-specific regressions be inspected?
- Can large private artifacts stay in appropriate locations with reliable identities and export?
- How much integration, ongoing operation, and dependency maintenance does the choice introduce?
- Does adoption remove more custom machinery than it adds?

Adopting directly, wrapping one platform, and building a custom store were separate outcomes; building was chosen. A backend-agnostic abstraction or multiple-backend support is not worthwhile.

## Assay packages used by consumer repositories

**Decided 2026-11-16, replacing the 2026-11-15 decision to copy the packages into each consumer:** Consuming repositories are developed on the same machine as Assay, and installing them on another machine is not a requirement. A consumer therefore depends on one Assay package, `@assay/sdk`, linked from the sibling Assay checkout with `bun link` (declared as `link:@assay/sdk`). It has five entry points: `@assay/sdk` (the adapter contract, the records, the comparison-policy types, and read-only Git helpers for the state of chosen files and the objects of a commit), `@assay/sdk/sqlite` (read-only snapshots of a live SQLite database; it needs `bun:sqlite`, so it is separate from the main entry point, which loads outside Bun), `@assay/sdk/record` (a project's own eval command imports its native evidence into the project's store in-process, as `assay import` would, when asked to; it also needs `bun:sqlite`), `@assay/sdk/results` (the research-results format, its strict reader and its mapping into records; see [one shared research-results format](#one-shared-research-results-format)) and `@assay/sdk/testing` (the conformance suite, test workspace, reference adapter and fixtures, and `run`). Consumers import no other `@assay/*` package. Project-specific adapters remain in their consuming repos, and edits in Assay are visible to consumers at once.

Not supported by this decision: a fresh clone, hosted CI or a container build that has no linked Assay checkout cannot install an adapter workspace. Registry publication remains outside this work; it is the way to lift that limit if it ever matters.

## One shared research-results format

**Decided 2026-12-04, replacing the earlier approach of adding no Assay API for research results:** Assay owns one versioned format that research scripts write, with its types, a strict reader and validator, artifact verification and the mapping into records ([as built](interfaces.md#the-research-results-format-and-reader-as-built)). A project's adapter recognizes the source and declares what it accepts (protocols and suites, metrics, criteria, whether per-case results are allowed) and keeps its comparison policy; a project's script produces the files.

Reason: more than one consumer needs the same thing, a study's results imported per case or in totals with their files verified and refusals that do not leak private values. Two project-owned readers would duplicate the strictness, containment and redaction rules, where a fault is costly and easy to leave in one copy. The condition on this decision is that no project needs its own branch in the shared reader; it holds for a per-case study and for a totals-only test, which differ only in their declaration and in whether they list cases. If a later source needs such a branch, that project keeps its own reader.

## Adding to a recorded execution

**Decided 2026-12-09:** a manifest of the shared format may say that it adds to an execution, with an optional `addition` name in `research-results/1` ([as built](interfaces.md#the-research-results-format-and-reader-as-built)). Its source and its own files take names of their own under the same run; the run, the trials and their outputs keep theirs. Manifests without the field are read and mapped as before.

Reason: a study is often scored again after it was recorded. A second manifest under the same execution was a changed copy of the first, so the import reported conflicts on the source and its files although nothing disagreed, and a real disagreement could not be told from them. A new `executionId` would have recorded a second run, with the new scores on other trials than the earlier ones.

Consequences: the format version is unchanged, so a reader from before the field refuses an addition as `unknown_field` rather than as an unsupported version. The reader still sees one manifest at a time and never the store, so keeping an execution's manifests consistent is the producer's task ([the rules](../libs/results/README.md#adding-to-a-recorded-execution)). The two name prefixes of additions are reserved against every other kind of source. No record schema or adapter version changes.

## Open design choices

| Question | Tradeoff and current leaning |
| --- | --- |
| Is fully offline use required? | **Decided 2026-11-12: not required.** Hosted or hybrid options remain eligible, but only under the data-handling constraints in [requirements](requirements.md#evidence-expectations): no evidence leaves the project's location without explicit per-project opt-in. Local-first remains the default behavior. |
| Does Assay own a public record format? | **Follows from the build decision (2026-11-12):** yes, Assay owns its record format. The exact record shapes remain illustrative until the first milestone pins them. |
| What persistence is sufficient? | **Leaning SQLite through Bun's built-in `bun:sqlite`** (no dependency, no service), with artifacts left where the project keeps them and referenced by locator and digest. A probe imported the evidence of both projects in under a second into a store smaller than its input. Not final until the first milestone pins the schema. |
| What evidence is copied? | Snapshots support later reassessment; references avoid duplicating large or sensitive data but can break. The minimum data-handling constraints in [requirements](requirements.md#evidence-expectations) apply regardless. **As built:** artifacts are referenced by default; Assay holds a copy only of a `captured` artifact, deleting it leaves a mark and no other record changes, and an export never includes artifact bytes (see [export and data controls](interfaces.md#export-and-data-controls-as-built)). Retention periods remain open. |
| Can a single stored record be deleted? | Records are immutable and refer to each other by digest, so removing one either rewrites its referrers or leaves them dangling. **As built:** no; a captured copy can be deleted and the store as a whole can be deleted. A redaction mark per record (the record's content replaced by a stated absence, its id kept so referrers still resolve and reports show it as deleted) would allow partial deletion; it is not built and needs a decision on whether the record's id and metadata may remain. |
| How much source state is retained? | Commit and dirty-path metadata are cheap but insufficient to reproduce uncommitted behavior. Patches or source bundles improve recovery and require privacy and size decisions. |
| How are adapters invoked? | **In-process TypeScript on Bun** (decided 2026-11-12); subprocesses only if runtime coupling hurts. **Adapter code lives in the consuming repo** (decided 2026-11-12); the interface and conformance suite are built and defined in Assay. No plugin ecosystem is needed to answer this. |
| Does an experiment need its own entity? | A question and grouping may suffice; a richer entity can express hypotheses and decisions but adds bookkeeping. Prefer the lighter interpretation until needed. |
| How are human review and decisions represented? | Assessments can hold judgments; dedicated records can express amendments, adjudication, or sign-off more clearly. Preserve provenance without building a review platform. |
| How does comparison express uncertainty? | Counts, deltas, overlap, and coverage are broadly useful. Statistical conclusions require domain-specific sampling and pairing assumptions; no universal test is selected. **As built:** reports hold counts with denominators, deltas, overlap, and coverage by defined state, and flags for what limits them; no significance test or interval is computed (see [the comparison library](interfaces.md#the-comparison-library-as-built)). |
| When does a project protocol permit reassessment? | Reusable outputs save work; held-out evaluation may deliberately forbid repeated judgment. The project remains authoritative. **As built:** Assay reads the protocol's refusal from the evidence (`settings.protocol.generic_rescore`, a `locked_evaluation_protocol` run warning) before any reassessment and refuses with the stated reason; the adapter may refuse further (see [rescore as built](interfaces.md#rescore-as-built)). |
| What does the shared run lifecycle own? | Delegation creates one entry point cheaply. Shared retries, cancellation, scheduling, and spend controls add coupling and are deferred unless demonstrated duplication justifies them. |
| Where do records live across projects? | A common index improves discovery; project-local stores simplify isolation and portability. **Per-project store by default** (decided 2026-11-12), private and outside every repository and the vault, with a global index only if cross-project listing proves needed. Ownership, suite discovery, and baseline selection need explicit semantics. |
| Is an agent skill part of the first useful interface? | It could improve disciplined use with little runtime complexity. Its content and packaging remain open; no MCP service or embedded agent is assumed. |

## Scope discipline

The agent project's framework and the vision project's evaluation stores are sources of requirements and potentially reusable code. Neither is selected as the foundation because it is mature or readily available. A prospective consumer's runtime architecture likewise does not dictate Assay's shape.

The design remains proportional if it makes evidence easier to recover, compare, and reassess across the two demonstrated consumers while preserving their existing evaluators. General-purpose execution infrastructure, a new UI, or a new service needs additional evidence of benefit.
