# Commands

Global options: `--config <path>`, `--store <path>`, `--json` (one JSON document on stdout; errors become a JSON object on stderr), `--help`. Option placement is free. Commands that only read (`list`, `show`, `compare`) never create or write a store. `rescore` writes the store (and only the store).

## `assay import <source-name-or-path>`

Reads one source through the project's adapter and stores what it yields in a single atomic import. The argument is a configured source name or a path (relative to the working directory). Prints how many records were stored, were already stored (unchanged), or conflicted, by kind.

- Importing the same source again stores nothing and says so: no second execution, repetition, or cost.
- The same run from another location (a copy, a snapshot) is the same run; the new location is recorded, and the output says "already stored; new location recorded" (JSON `noop` is false, because the store changed). `noop` is true only when nothing at all was new.
- A source whose content differs from what is stored under the same identity is a **conflict**: both versions are kept, the first stored stays the default, and the output lists each conflict. The command exits 9. A conflicting version is never counted as another execution, repetition, or cost.
- An import that fails (unsupported source version, malformed source, records the store refuses) stores nothing.

## `assay list`

Never creates or initializes a store: with no store file it reports that none exists yet, and a blank or non-Assay file at the store path is refused as "not an Assay store" (exit 7) and left untouched. `show` behaves the same, with exit 8 when there is no store.

Counts per kind of record, then the sources (with every location each was read from), the runs, and the assessments. Each run shows its status, origin (live, mock, replay, mixed), arms with their trial counts, outcome counts, call counts and billed cost, conflicts, and its **warnings** (for example an unsigned question bank or a dirty working tree). Each assessment shows its evaluator, how many members it has and how they got there (original, amended, carried forward), what it supersedes, and its run's warnings.

## `assay show <run-or-assessment>`

`<run-or-assessment>` is a run key (`native:<key>` or `legacy:<key>` when the same key names both), a run or assessment record id as printed by `list`, or a unique prefix of one.

For a run: question, start, origin; configuration, commit, dirty state and changed paths; dataset identity; what a scenario digest covers; warnings; arms with their configurations, outcomes, calls, and cost; trials that did not complete, with errors and any call dispatched with no recorded outcome; artifacts verified now (see below); assessments; conflicts with both versions; every location the run was read from.

- `--arm <id>` limits the report to one arm of a run. Identities (run, arm, scenario, repetition) are kept.
- `--trials` lists every selected trial by identity. `--members` lists the members of each assessment. `--artifacts` lists every artifact; by default only those not available are listed.
- Anything the source did not provide is printed as `missing (reason)`. Cost the source did not report is "unknown", counted separately from billed cost; it is never shown as zero. A legacy run, which records no calls at all, shows its calls and cost as missing.
- **Artifacts are verified when shown**, against the files they point at, in the locations the run was read from: `referenced` or `captured` (present and matching), `changed` (present, different bytes), `missing`, or `unverifiable` (for example, permission denied, or a locator that leaves the location, including through a symbolic link that points outside it; a link that stays inside is followed). Verification changes nothing stored.

## `assay compare --baseline <assessment> --candidate <assessment>`

Compares two assessments and prints what can and cannot be said about the pair. Each side is an assessment record id as printed by `list` (the 12-digit short form works if it is unique, as in `show`); there is no "latest" or "previous". A run is not an assessment: name the assessment of one arm of it. Exit code 0 means the comparison was produced, whatever its status: an incomparable pair is reported with its flags, not refused.

- `--select <record-id>` (repeatable) reads another stored version of a run or of an observation of the two assessments, instead of the first-stored one, when the store holds conflicting versions. The id is the exact record id of that version. An id that is not a version of a record the comparison reads (an observation of another arm or run; an evaluation, which is always read at the version its assessment names, so it cannot be selected) is refused as a usage error that names it, rather than ignored. The comparison flags every conflict either way.
- `--cases <n|all>` limits how many changed cases the text lists (default 20). It does not change the JSON.
- `--json` prints the whole report as one JSON document, the same bytes every time for the same store, with every record id in full.
- There is no way to give `compare` a comparison policy from the command line: a policy is a library input that a project passes to `@assay/compare`. The command therefore always runs without one, says "no policy: no improvement or regression labels", and labels nothing.
- It is refused while the project is restricted (exit 6), and with no store (exit 8). It writes nothing.

### Reading the output

1. **Comparability, first.** `CLEAR`, `INCOMPLETE`, or `INCOMPARABLE`, then every flag grouped by severity. `INCOMPARABLE` flags mean the sides were produced under different rules or contexts, or their cases cannot be matched (a different suite or case-key space, declared context or protocol, evaluator or scorer attribution, or review coverage; without paired cases, a different dataset or expectation version): the counts below are still true, but they are not like for like. `INCOMPLETE` flags mean evidence is absent, unfinished, or unsettled (units pending review, unassessed or failed, uncomputable metrics, conflicting versions, no per-case data). Notes inform without limiting. Flags are warnings, not errors. A difference in scorer attribution is stated as possibly reflecting the scorer change; it is never presented as the system improving.
2. **Policy.** `POLICY: none` with no policy, otherwise the policy's id, version, and settings, whether labels are available, and any acceptance of a scorer difference. Without a policy nothing in the output is an improvement or a regression.
3. **Both sides, resolved.** For the baseline and the candidate: the assessment, the run and its stored version, the arm and its configuration, the evaluator and its scorer attribution (the code revision the adapter attributed, or `missing`), the expectation version, the dataset and what a scenario digest covers, what the run's trials did and cost, the population (expected, observed, assessed, unassessed, reused, with the denominators), the review coverage (pending review; original, amended, and carried-forward members), and the criterion results counted by state.
4. **Alignment.** Cases are paired by case key and scenario digest, never by repetition number, and each count is written against its denominator (`20 of 25`). A same-key case with a different digest is `changed input` only when the adapter declares that its digest covers input alone; otherwise it is `changed scenario identity (input equivalence unknown)`, and no improvement claim can be made about it. `same id only` means a digest is unknown on a side: only the name matches. When a side keeps no per-case results the section says `unavailable`: a stated limit of the evidence, not an error.
5. **Coverage states.** The legend printed after the alignment defines the states used for counts, and none stands in for another or for zero: judged (passed or not met; a not-met verdict is a result), missing, inapplicable, failed, unevaluated, pending review, uncomputable, unavailable.
6. **Metrics.** Each metric either side records, with its unit, direction, and aggregation. A delta appears only where both sides computed the metric under one definition (and, without per-case alignment, under one established context); otherwise it is `withheld` with the reason. An uncomputable metric is never zero.
7. **Cases.** The cases that differ, those whose scenario identity or presence differs first, each with both sides' status, digest, repetition counts, the criteria whose results differ, each criterion that is inapplicable in every repetition on both sides (printed as `not applicable to this case on either side`: nothing was expected of it, and it is not a gap; it counts as `inapplicable`, never as judged or missing), and the evidence behind it: every observation and evaluation the side's tallies come from, as shortened record ids (`--json` has them in full, and every one is a record in the store). The list stops at `--cases` and says how many more there are.

## `assay rescore <assessment> --label <text> --evaluator <id[@revision]>`

Scores the saved outputs of an assessment again, through the project's adapter, and records the result as a **new assessment** beside the original. The original assessment and its evaluations are never changed, and nothing is written to the source files. `<assessment>` is an assessment record id as printed by `list` (or a unique prefix, as in `show`); a run is not an assessment, so name the assessment of one arm of it. The adapter is loaded as `import` loads it (see [configuration](configuration.md)) and must offer `assess` (see [adapters](adapters.md)).

- `--label <text>` (required) names the new assessment and is part of its identity. `--evaluator <id>` or `<id>@<revision>` (required) is the scorer to ask the adapter for; without a revision the adapter's current one is meant. The revision follows the last `@`, except that an `@` that opens the id belongs to a scoped id: `judge@3` is id `judge`, revision `3`; `@acme/judge` is the id `@acme/judge` with no revision; `@acme/judge@3` is that id at revision 3. A scoped id must be `@scope/name`. An evaluator the adapter does not offer is refused by the adapter with its reason.
- `--settings <json>` or `--settings @<file>` gives the scorer settings (a JSON object; a file is relative to the working directory). They are passed to the adapter and recorded on the new assessment.
- `--authorize-spend` allows an adapter that declares it can spend money (a model-based judge) to run; `--spend-cap <usd>` passes the project's cap to it and records it, and needs `--authorize-spend`. Spending is never implied: without `--authorize-spend` a spending adapter is refused, and a cap alone authorizes nothing. An adapter that declares it cannot honor a cap is refused even when authorized.
- A scorer that would send evidence to a hosted service is refused: the project configuration has no setting that enables a hosted destination, so none is ever enabled from the command line.
- The time recorded as `assessedAt` is read from the clock once, by the command.
- `--json` prints the structured outcome: the basis and the new assessment (evaluator, scorer commit and dirty state, settings), the attempt record with the gate's decision, the artifacts verified and any usage, the number of evaluations, `status` (`stored`, `already_present`, or `conflicts`) and the record counts.

What it checks, in order, and refuses with every reason that applies, storing nothing: the project is not restricted (exit 6); the assessment is stored (exit 8); the evidence's own protocol permits a reassessment (a locked evaluation does not: its statements are quoted with where they were made, exit 10); a spending or hosted adapter has the authorization and opt-in it needs; the evidence can be reassessed (the run is stored, per-case outputs were saved, no version is in conflict); every output the scorer would read is present and matches its recorded digest (each one that does not is named with its trial, its state, and why); and what the adapter returns is a new, well-formed assessment of exactly that evidence, covering every trial that was handed over (a trial it did not score is listed under the assessment's `settings.unassessed` with the reason). A saved output that is edited after it was verified is refused when the scorer reads it.

The evidence's protocol is judged before the adapter's own limits. An adapter that offers no `assess` (an import-only adapter) or whose module cannot be loaded is reported as that (exit 4) only when the evidence allows a rescore; for a locked evaluation the refusal is the protocol's (exit 10), with its stated reason and where it was made, because the protocol forbids the rescore whatever the adapter could do. Before any of that: a restricted project is exit 6 first, before the adapter module is loaded or anything is read, even when the assessment named is not stored; then an assessment that is not stored is exit 8 whatever the adapter.

The output says what was assessed, the new assessment's id, its evaluator and scorer commit (and whether the scorer's working tree was dirty), the evaluations recorded, the usage reported (calls, tokens, cost; none for a deterministic scorer), whether the rescore was newly stored, and any conflicts. Repeating the same rescore stores nothing and says "already stored", at any time: the assessment's identity and content do not depend on when it was made. The same label with a different result (other settings, say) is refused rather than stored as a second version; use another label. When `--evaluator` names a revision the clash is found before the adapter runs, so nothing is spent; without one, only after, and the refusal then prints the usage the adapter reported ("usage was incurred but nothing was stored: ...", also in `--json` as `error.usage`), as it does when the adapter's output is not a valid assessment or the store cannot take it. The result can then be compared with the original: `assay compare --baseline <original> --candidate <rescored>` flags the difference in scorer attribution.

## `assay restrict --reason <text>` and `assay unrestrict`

`restrict` marks the project's evidence as access-restricted with a stated reason; `list`, `show`, `compare`, and `rescore` then refuse (exit 6) and print the reason (`rescore` before it loads the adapter or reads any evidence). `unrestrict` lifts it. See [store](store.md).

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Unexpected error |
| 2 | Usage: unknown command or option, missing argument (for `rescore`, a missing `--label` or `--evaluator`, a malformed evaluator, settings, or cap, or `--spend-cap` without `--authorize-spend`; for `compare`, a missing side, a bad `--cases`, or a `--select` that is not a stored version of a run or an observation, or that names a record the comparison does not read, an evaluation included) |
| 3 | Project configuration missing or invalid |
| 4 | Adapter module not loadable, invalid, incompatible contract version, or it produced records the store refuses; for `rescore`, an adapter that offers no `assess` (and whose evidence's protocol does not already forbid the rescore, which is exit 10), whose `assess` throws, or that returns something that is not a new assessment of the evidence it was given |
| 5 | Source unreadable: unsupported source version, or malformed |
| 6 | Project is access-restricted (`list`, `show`, `compare`, `rescore`) |
| 7 | Store unusable: unsupported schema version, not a store, belongs to another project, busy, location refused |
| 8 | Not found: run, assessment, arm, or source; for `compare`, an assessment id that is not stored (or names a run), a `--select` id that is not stored, or no store; for `rescore`, an assessment that is not stored (or names a run), or no store |
| 9 | Import (or rescore) completed but some records conflict with stored evidence |
| 10 | `rescore` refused and stored nothing: the dispatch gate said no (the evidence's protocol, a spending adapter without authorization or without a supported cap, a hosted destination), a saved output is missing or changed, the saved evidence cannot be reassessed, the label already holds a different result, or the adapter refused. Every reason is printed |
