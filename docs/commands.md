# Commands

Global options: `--config <path>`, `--store <path>`, `--json` (one JSON document on stdout; errors become a JSON object on stderr), `--help`. Option placement is free.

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

## `assay restrict --reason <text>` and `assay unrestrict`

`restrict` marks the project's evidence as access-restricted with a stated reason; `list` and `show` then refuse (exit 6) and print the reason. `unrestrict` lifts it. See [store](store.md).

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Unexpected error |
| 2 | Usage: unknown command or option, missing argument |
| 3 | Project configuration missing or invalid |
| 4 | Adapter module not loadable, invalid, incompatible contract version, or it produced records the store refuses |
| 5 | Source unreadable: unsupported source version, or malformed |
| 6 | Project is access-restricted |
| 7 | Store unusable: unsupported schema version, not a store, belongs to another project, busy, location refused |
| 8 | Not found: run, assessment, arm, or source |
| 9 | Import completed but some records conflict with stored evidence |
