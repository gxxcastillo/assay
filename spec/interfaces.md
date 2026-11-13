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

Import is a separate operation from `recordRun` (see [the adapter contract as built](#the-adapter-contract-as-built)): an adapter reads a source and yields records, and the store imports them. An imported run can have incomplete provenance, but carries that limitation. Reimporting the same source observation must not create a second execution or repetition (see [persistence](architecture.md#persistence-and-recovery)); the identity scheme and conflict handling are still to be defined before this interface becomes a contract.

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

## The adapter contract as built

The package `@assay/adapter-contract` holds the contract as types, one constant, and a few pure functions. It imports types from `@assay/records` and, at runtime, only its project-id rule (one regular expression and a one-line check, shared with the store); `@assay/records` has no dependencies. It carries no database, store, or file access, so a consuming repository takes on almost no runtime weight by depending on it. Adapters live in the consuming repository. The sketches above stay sketches; this section records what exists.

- **Adapter.** An adapter has a name and version (recorded on every import attempt), the source system's name, the contract version it was written against, the source versions it reads (text, with `"legacy"` for a shape that has no header), a capability declaration, the metric meanings it supplies (name, unit, direction of improvement, aggregation), and one operation, `import(request) -> { sourceVersion, records }`. The request carries the project id, the location to read, and the import time (supplied by the caller so an adapter reads no clock). The records are plain data; the store validates them and writes them in one atomic import. An adapter never touches the store.
- **Import duties.** Name records by the source system's identity, never by a generated id, path, or time; emit `missing(reason)` for what a legacy shape lacks and `unknown` cost for what is not recorded; carry the run header's commit as the scorer attribution of imported assessments; turn header fields such as an unsigned bank or a dirty tree into run warnings; state what a scenario digest covers or that it cannot say; refuse an unsupported source version with an `UnsupportedSourceVersionError` before reading anything else. An artifact's `locator` is relative to the source location it was read from, and the source record's `locator` is that location, so a consumer verifies with the source location as root.
- **Capabilities.** `import` is always offered and never spends. `assess` and `run` may be declared, each with whether it can spend, so the shape is stable; contract version 1 defines no method for them and nothing dispatches them. The declaration also lists the origins the adapter's evidence can carry and whether capture is incremental or only at the end of a run.
- **Contract version.** An integer, currently 1. `defineAdapter` throws an `IncompatibleContractError` naming both versions when an adapter declares one this build does not support, and an `InvalidAdapterError` listing every problem when the declaration is malformed.
- **Dispatch gate.** `evaluateDispatch` is a pure function that nothing calls yet, because no operation can spend or transmit. It always requires protocol and access permission; it requires the destination's per-project opt-in only for a hosted destination; and it requires explicit spend authorization plus a project spend control the adapter supports only for an operation that can spend. It reports every refusal that applies, each with its reason. A local deterministic operation passes on permission alone.
- **Project configuration.** A JSON object with `version`, the `project` id (the same rule as a store name), `adapter` (the module to import, an optional export name, and optional JSON options), and `sources` (named locations). It is validated by `validateProjectConfig`. The configuration and the adapter module it names live in the consuming repository; relative paths are meant relative to the configuration file, and Assay ships no project code.
- **Conformance suite.** `@assay/testing/conformance` exports `registerConformance(adapter, fixtures)`, which registers `bun:test` tests that an adapter in any repository runs against its own invented fixtures and a real temp-dir store: it declares a compatible contract and capabilities, emits valid records, preserves the source's identities, keeps its records within its declaration, refuses unknown source versions, reimport is a no-op, the same source from two locations is one execution, it emits the same records every time, and (when the fixtures can alter a source) an altered copy is a conflict. `@assay/testing` also holds a reference adapter over an invented source format and synthetic fixture builders, which Assay's own tests use.

## The comparison library as built

The package `@assay/compare` holds `compare(store, baseline, candidate, options?)`. It takes two assessment record ids and reads through the store's public interface (after `requireAccess("inspect")`); it never writes, never chooses a "latest" or "previous", and returns a report as plain data in a deterministic order, so formatting belongs to the caller. The decisions it records:

- **Report.** Both sides resolved (assessment, run and version read, arm, evaluator, scorer attribution as the adapter supplied it or missing, expectation version, settings, execution, coverage); the policy's identity or "no policy"; comparability (flags with a severity of `incomparable`, `incomplete`, or `note`, and a status derived from them); alignment counts with denominators; one entry per case key with each side's status, repetition counts, and evidence links to the observation and evaluation records; per-criterion tallies; metric comparisons; and the label status.
- **Matching and repetitions.** As in [concepts](concepts.md#comparison). A case is counted once however many repetitions it has; criterion results are tallied over each side's independent, completed, assessed observations; a failed, interrupted, or unassessed repetition stays in the repetition counts. A case key is a scenario id, an arm-qualified scenario id (when the assessment names no arm; the arm id's slashes are escaped so two pairs never share a key), or a legacy key; two sides in different key spaces are flagged `case_keys_differ` and their alignment is unavailable.
- **Aggregate-only sources.** Where a side has no members and no observations, per-case overlap is `unavailable`. Aggregate metrics are compared only when both sides share an established context: the same dataset (or run), the same expectation version, and a comparison context or protocol that both sides state, under `settings.context` or `settings.protocol`, and that does not differ. Otherwise each metric is withheld with the reason and the difference is flagged. An adapter that wants such summaries compared states the context there.
- **Policy hook.** A `ComparisonPolicy` has an identity and three optional methods: `acceptScorerDifference`, `metric` (a direction of improvement or "not comparable"), and `criterion` (a label or "not comparable"). Without a policy the report holds counts, deltas, overlap, and coverage and no improvement or regression label anywhere. With one, no label (per case, per criterion, or per aggregate metric) appears unless a policy exists, the comparison is not flagged `incomparable` and its scorers are comparable and, where cases cannot be paired, its expectation versions are (a policy can accept a scorer or evaluator difference; otherwise it is reported as possibly a scorer change and nothing is labelled), and no evidence the whole comparison rests on is missing or in conflict (an unreadable member, a conflicting assessment or run, expected trials never observed); and the item itself is like for like: a case needs established input equivalence, every independent repetition completed and assessed, in equal number, on both sides, and intact evidence (no conflicting observation or evaluation version of its trials, no evaluation of another version, no member trial outside the assessment's arm or run, which is kept out of its repetition counts and flagged `member_out_of_scope`); a criterion needs a verdict (passed or not met) from every independent repetition on both sides, equal in number, so an unevaluated, errored, missing, or inapplicable result withholds it (`different verdict coverage` for the last); a case is labelled only when every criterion either side holds is labelled; an aggregate metric needs, when cases are paired, the whole compared population to qualify, the same dataset and expectation version on both sides, and the evidence to be complete (no incomplete flag such as an unknown dataset, unassessed or failed units, pending review, or a run that is not stored) and, without pairing, one established context and the same incomplete flags (except the stated lack of per-case data). A metric the sides declare with different directions of improvement is flagged `metric_directions_differ`, keeps its delta, and is not labelled. A run that is not stored is never the same run as another. Every withheld label states why, and a report flagged `incomparable` has `labels.state` of `withheld` and no label anywhere. Project scoring stays in the project and Assay computes no statistics. A selection (`select`) that names a record the comparison does not read throws instead of being ignored.

The CLI exposes it as `assay compare` (see [the CLI as built](#the-cli-as-built)); it supplies no policy, so its reports hold no labels.

## The CLI as built

The package `@assay/cli` (a `bin` named `assay`) parses arguments, wires the libraries together, and formats output; the rules (identity, conflicts, access, verification, counting) are in the libraries it calls, and `--json` prints the same reports the text form is made from. It has no network code and nothing it does can spend money. What runs now is `import`, `list`, `show`, `compare`, `restrict`, and `unrestrict`; `run` and `rescore` above are still candidates. User documentation is in [`docs/`](../docs/README.md); the decisions it records:

- **Project resolution.** The configuration file is the `--config` flag, else the `ASSAY_CONFIG` environment variable, else `assay.config.json` in the working directory or the nearest parent that has one. The store is the `--store` flag, else `ASSAY_STORE`, else the private default location (see [architecture](architecture.md#persistence-and-recovery)).
- **Loading an adapter module.** The configuration's `adapter.module` is a path (relative to the configuration file) or a package name (resolved from the configuration file's directory). The adapter is the export named by `adapter.export`, or the default export. A function export is a factory, called with `adapter.options` (`{}` when absent), that returns the adapter or a promise of it. The CLI imports the module in its own process, passes the result through `defineAdapter` (so an incompatible contract version is refused before anything is read), and only then reads the source. Assay ships no adapter. Importing a module runs its code, so the configuration is as trusted as the repository that holds it.
- **Import.** `assay import <name-or-path>` takes a configured source name (its location is relative to the configuration file) or a path, passes that one location to the adapter, and stores the records in one atomic import. An adapter reads one source per call, so a configured location must be one the adapter accepts; the CLI does not enumerate a directory of runs. An import that finds conflicts stores everything, prints each conflict, and exits with a distinct non-zero code.
- **Reading.** `list`, `show`, and `compare` refuse while the project is restricted and print the reason. `show` takes a run key, a run or assessment record id, or a unique prefix of an id. `--arm` selects one arm of a run. A run's artifacts are verified when it is shown, never stored as a property of the evidence. Warnings that a run carries are printed with the run in `list`, in `show`, and with its assessments.
- **Comparing.** `assay compare --baseline <assessment> --candidate <assessment>` names each side by an assessment record id (or a unique prefix of one, resolved as `show` resolves it); a run key is refused as a side. It opens the store without creating it (exit 8 when there is none), calls `compare` with no policy, and prints the report: the comparability status and its flags grouped by severity first, then the policy line ("no policy: no improvement or regression labels"), both sides resolved with their populations and review coverage, the alignment counts with their denominators, a legend of the coverage states, the metrics, and the changed cases with the evidence records behind each side. `--select <record-id>` (repeatable) reads another stored version of a run or an observation of the compared assessments (a record the comparison does not read, an evaluation included since it is always read at the version its assessment names, is a usage error, exit 2); `--cases <n|all>` limits the cases listed in text (default 20); `--json` prints the report as is, byte for byte the same for the same store. A comparison that is flagged, even as incomparable, exits 0: the flags are the result. A policy is a library input and the CLI has no loader for one, so a command-line comparison never labels anything; a project that wants labels calls the library with its policy.
- **Exit codes.** 0 success; 1 unexpected; 2 usage; 3 configuration; 4 adapter (not loadable, invalid, incompatible contract version, or producing records the store refuses); 5 source (unsupported version or malformed); 6 restricted; 7 store (unsupported version, not a store, wrong project, busy, unusable location); 8 not found (for `compare`: an assessment or `--select` id that is not stored, or no store); 9 imported with conflicts. `compare` adds no code.

## Candidate CLI experience

```sh
assay list --project sobremesa --suite historian
assay show <run-id>
assay run historian --config candidate
assay compare --baseline <assessment-id> --candidate <assessment-id>
assay rescore <run-id> --evaluator <evaluator-ref>
```

`compare` is built (see [the CLI as built](#the-cli-as-built)). `run` delegates to the selected integration. `rescore` requests a new assessment of saved evidence and may be rejected by protocol or missing artifacts. “Offline rescoring” means no rerun of the system under test; a model judge would still need network access and possibly spend authorization.

Convenient suite names resolve within an explicit project or current project configuration. Human-readable output and structured output for agents are desirable. Filtering and the flags of commands that do not exist yet remain unresolved; what exists is recorded in [the CLI as built](#the-cli-as-built). No command implicitly authorizes paid calls or bypasses existing runner controls.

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
