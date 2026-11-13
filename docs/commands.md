# Commands

Global options: `--config <path>`, `--store <path>`, `--json` (one JSON document on stdout; errors become a JSON object on stderr), `--help`. Option placement is free. Commands that only read (`list`, `show`, `compare`) never create or write a store.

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
7. **Cases.** The cases that differ, those whose scenario identity or presence differs first, each with both sides' status, digest, repetition counts, the criteria whose results differ, and the evidence behind it: every observation and evaluation the side's tallies come from, as shortened record ids (`--json` has them in full, and every one is a record in the store). The list stops at `--cases` and says how many more there are.

## `assay restrict --reason <text>` and `assay unrestrict`

`restrict` marks the project's evidence as access-restricted with a stated reason; `list`, `show`, and `compare` then refuse (exit 6) and print the reason. `unrestrict` lifts it. See [store](store.md).

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Unexpected error |
| 2 | Usage: unknown command or option, missing argument (for `compare`, a missing side, a bad `--cases`, or a `--select` that is not a stored version of a run or an observation, or that names a record the comparison does not read, an evaluation included) |
| 3 | Project configuration missing or invalid |
| 4 | Adapter module not loadable, invalid, incompatible contract version, or it produced records the store refuses |
| 5 | Source unreadable: unsupported source version, or malformed |
| 6 | Project is access-restricted (`list`, `show`, `compare`) |
| 7 | Store unusable: unsupported schema version, not a store, belongs to another project, busy, location refused |
| 8 | Not found: run, assessment, arm, or source; for `compare`, an assessment id that is not stored (or names a run), a `--select` id that is not stored, or no store |
| 9 | Import completed but some records conflict with stored evidence |
