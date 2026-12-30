# Commands

Put `--config <path>`, `--store <path>`, and `--json` after the command name. With `--json`, the report is one JSON document on stdout and errors are JSON on stderr. Use `assay --help` for usage. See [store](store.md) for which commands create or upgrade a store.

## `assay check <directory-or-manifest>`

Checks a [`research-results.json`](../libs/results/README.md#checking-a-manifest-before-import) against the format version and schema, before an adapter has to accept its protocol. Name the manifest or the directory that holds it, relative to the working directory; an empty argument is a usage error (exit 2). It takes only `--json` (and `--help`). It reads the manifest and no other file, and uses no project configuration, adapter, or store.

A pass exits 0 and names the supported version, the scope of the check, and what is still checked at import. With `--json`:

```json
{
  "scope": "manifest_schema",
  "formatVersion": "research-results/1",
  "pending": ["manifest_consistency", "protocol_acceptance", "case_consistency", "referenced_file_verification"]
}
```

So a manifest with a broken arm reference or absent evidence passes here and is refused on import. The adapter can also refuse a directory that holds more than one source it recognizes.

A refusal exits 5. Each problem is a field path and a code; no value, unknown key, or parser excerpt from the manifest is repeated. With `--json`, `error.issues` holds every `{path, code}`. Text lists the first ten and counts the rest. A missing or unsupported format version is the one issue `formatVersion: unsupported_version`.

## `assay import <source-name-or-path>`

Reads one source through the project's adapter and stores what it yields in a single atomic import. Pass a configured source name or a path relative to the working directory. If the path names a directory, the adapter interprets that directory as one source. The CLI does not enumerate runs. The report counts stored, unchanged, and conflicting records by kind.

- Importing the same source again stores nothing and says so: no second execution, repetition, or cost.
- The same run from another location (a copy, a snapshot) is the same run; the new location is recorded, and the output says "already stored; new location recorded" (JSON `noop` is false, because the store changed). `noop` is true only when nothing at all was new.
- A source whose content differs from what is stored under the same identity is a **conflict**: both versions are kept, the first stored stays the default, and the output lists each conflict. The command exits 9. A conflicting version is never counted as another execution, repetition, or cost.
- An import that fails (unsupported source version, malformed source, records the store refuses) stores nothing.

## `assay list`

With no store, `list` reports that nothing has been imported. A blank or non-Assay file at the store path is refused (exit 7).

The project's data controls come first (access restriction, hosted destinations enabled; see `show` with no argument), then counts per kind of record, then the sources (with every location each was read from), the runs, and the assessments. Each run shows its status, origin (live, mock, replay, mixed), arms with their trial counts, outcome counts, call counts and billed cost, conflicts, and its **warnings** (for example an unsigned question bank or a dirty working tree). Each assessment shows its evaluator, how many members it has and how they got there (original, amended, carried forward), what it supersedes, and its run's warnings.

## `assay show` (no argument): the project's data controls

Prints what the project has set about who may read its evidence and where it may go, and where Assay keeps its own copies. It is not refused while the project is restricted, because the restriction is exactly what it states; only the list of deleted copies, which is evidence, is withheld then. With no store it prints the defaults (nothing restricted, no destination enabled) and creates nothing; a store from an older Assay is read as it is, without upgrading it (its restriction is shown; it predates opt-ins and deletions, so none are held); `--arm`, `--artifacts`, `--members`, and `--trials` are refused with it (exit 2).

- **Access:** unrestricted, or restricted since when and why.
- **Hosted destinations:** each one the project enabled, with when and why; none is the default. See `assay destination`.
- **Copies:** the directory where Assay keeps its own captured copies of artifact bytes (`<store file>.captured`), and each copy deleted so far with when and why. See `assay delete`.
- `--json` prints `{ store: { path, exists }, controls: { project, restriction, hostedDestinations, copyArea }, deletedCopies }` (`deletedCopies` is `null` while restricted).

## `assay show <id>`: the evidence of a run, an assessment, or a trial

| Subject | `<id>` | Flags |
| --- | --- | --- |
| Run | a run key (`native:<key>` or `legacy:<key>` when the same key names both), or a run record id | `--arm <id>`, `--trials`, `--members`, `--artifacts` |
| Assessment | an assessment record id | `--members`, `--artifacts` |
| Observation (one trial) | an observation record id, as `compare` and `show <run> --trials` print it | `--artifacts` |

A record id may be given as printed (the 12-digit short form) or as any unique prefix. `--json` and the other global options work with each. A flag that does not apply to the subject is refused (exit 2) with the flags that do.

For a run: question, start, origin; configuration, commit, dirty state and changed paths; dataset identity; what a scenario digest covers; warnings; arms with their configurations, outcomes, calls, and cost; trials that did not complete, with errors and any call dispatched with no recorded outcome; artifacts verified now (see below); assessments; conflicts with both versions; every location the run was read from.

For an assessment: its run's warnings; the evaluator, membership, and metrics; the evidence behind it, verified now; conflicts.

For an observation: its run, arm, case, repetition, outcome and error; its run's warnings; its outputs, verified now; conflicts. It is the exact stored version the id names, also when another version of the same trial is stored.

**Which files are shown.**

- **Trial outputs** belong to the run or selected arm, to the exact trial versions the assessment judged, or to the named observation. Use `--trials` on a run to get the observation IDs.
- **Shared files** include a run's manifest and supporting files, even for totals-only results. Run and assessment views include them. The run view includes additions imported for the same run version and adapter `system`. An assessment from an addition lists the files of its first delivery. Files belonging to an addition show `[addition <name>]` in text and carry an `addition` field in JSON. Shared files are verified only at locations of a delivery that brought them.
- **Linked files** record additional evidence read by the operation that created an assessment.

Text lists files that need attention and counts every status. `--artifacts` lists every file. `--json` always includes the full lists in `artifacts`, `sharedArtifacts`, and, for assessments, `linkedArtifacts`. `--members` lists the members of each assessment.

Assay checks files against their digests at read time. A matching file is `referenced` or `captured`; otherwise it can be `changed`, `missing`, or `unverifiable`. A recorded deletion appears as `deleted`, with its time and reason. The trial list also reports how many outputs each trial lost (`deletedOutputs` in JSON).

Calls with unknown cost are counted separately from billed cost. Research results and legacy runs contain no call evidence, so `show`, `list` and `compare` display their calls, cost, and call-derived origins as missing. Research results also carry a `no_calls_recorded` warning; if another source has stored trials with calls under the same suite and run id, the run's calls, cost, and origins are displayed. In `--json`, a run with missing calls has `callsRecorded: false`, while its call totals stay numbers and its `origin` fields keep a value. `callsRecorded` covers the whole run, arms and trials included: when it is `false`, neither the call totals nor the call-derived `origin` fields are meaningful.

## `assay compare --baseline <assessment> --candidate <assessment>`

Compares two assessments and prints what can and cannot be said about the pair. Each side is an assessment record id as printed by `list` (the 12-digit short form works if it is unique, as in `show`); there is no "latest" or "previous". A run is not an assessment: name the assessment of one arm of it. Exit code 0 means the comparison was produced, whatever its status: an incomparable pair is reported with its flags, not refused.

- `--select <record-id>` (repeatable) reads another stored version of a run or of an observation of the two assessments, instead of the first-stored one, when the store holds conflicting versions. The id is the exact record id of that version. An id that is not a version of a record the comparison reads (an observation of another arm or run; an evaluation, which is always read at the version its assessment names, so it cannot be selected) is refused as a usage error that names it, rather than ignored. The comparison flags every conflict either way.
- `--cases <n|all>` limits how many changed cases the text lists (default 20). It does not change the JSON.
- `--json` prints the whole report as one JSON document, the same bytes every time for the same store, with every record id in full.
- The CLI runs without a policy and reports no improvement or regression labels. The linked SDK exposes policy types only. See the [comparison library](../libs/compare/README.md#the-policy-hook) for the workspace API.
- It is refused while the project is restricted (exit 6), and with no store (exit 8). It writes nothing.

### Reading the output

1. **Comparability.** Start with `CLEAR`, `INCOMPLETE`, or `INCOMPARABLE` and their flags. An incomparable pair can still have useful counts. The flags explain which conclusions the evidence supports.
2. **Both sides.** Check each assessment's resolved run version, arm, evaluator, dataset, counts, and review coverage. Calls, cost and origin read `missing` where they are unknown, as in `show`; in JSON the side's `execution.callsRecorded` is `false`, and neither its totals nor its origins, the per-trial ones under `cases` included, mean anything.
3. **Alignment.** Check shared and unmatched cases and their denominators. For each criterion it counts the shared cases passed by both sides, one side only, or neither; cases that are not like for like in themselves, or have no single verdict on a side, are reported as not counted. These counts are given even for an incomparable pair. A case matched by id alone has unknown input equivalence.
4. **Metrics.** A delta needs two computed values under one definition. For aggregate-only results the sides also need an established shared context.
5. **Changed cases.** Read the differences and follow observation IDs with `assay show <id>`. `--cases` limits the text list.

The [comparison reference](../libs/compare/README.md) defines the coverage states, comparability flags, and label rules.

## `assay rescore <assessment> --label <text> --evaluator <id[@revision]>`

Scores the saved outputs of an assessment again, through the project's adapter, and records the result as a **new assessment** beside the original. The original assessment and its evaluations are never changed, and nothing is written to the source files. `<assessment>` is an assessment record id as printed by `list` (or a unique prefix, as in `show`); a run is not an assessment, so name the assessment of one arm of it. The adapter is loaded as `import` loads it (see [configuration](configuration.md)) and must offer `assess` (see [adapters](adapters.md)).

- `--label <text>` (required) names the new assessment and is part of its identity. `--evaluator <id>` or `<id>@<revision>` (required) is the scorer to ask the adapter for; without a revision the adapter's current one is meant. The revision follows the last `@`, except that an `@` that opens the id belongs to a scoped id: `judge@3` is id `judge`, revision `3`; `@acme/judge` is the id `@acme/judge` with no revision; `@acme/judge@3` is that id at revision 3. A scoped id must be `@scope/name`. An evaluator the adapter does not offer is refused by the adapter with its reason.
- `--settings <json>` or `--settings @<file>` gives the scorer settings (a JSON object; a file is relative to the working directory). They are passed to the adapter and recorded on the new assessment.
- `--authorize-spend` allows an adapter that declares it can spend money (a model-based judge) to run; `--spend-cap <usd>` passes the project's cap to it and records it, and needs `--authorize-spend`. Spending is never implied: without `--authorize-spend` a spending adapter is refused, and a cap alone authorizes nothing. An adapter that declares it cannot honor a cap is refused even when authorized.
- A scorer that would send evidence to a hosted service is refused unless the project enabled that destination (`assay destination enable <name>`; off by default, per project). Nothing in the configuration file or on the `rescore` command line enables one.
- The time recorded as `assessedAt` is read from the clock once, by the command.
- `--json` prints the structured outcome: the basis and the new assessment (evaluator, scorer commit and dirty state, settings), the attempt record with the gate's decision, the artifacts verified and any usage, the number of evaluations, `status` (`stored`, `already_present`, or `conflicts`) and the record counts.

A restriction (exit 6) or missing assessment (exit 8) is reported before loading the adapter. A locked protocol (exit 10) takes precedence over a missing or unloadable scorer (exit 4). Unusable evidence or an output that fails verification also exits 10 before scoring. Assay reports each output that fails verification with its trial and the reason. See the [reassessment reference](../libs/assess/README.md) for the validation order.

Repeating an identical result reports `already stored`. An assessment identity already held by a different result exits 10. Naming the evaluator revision lets Assay detect a clash before dispatch. Without a revision, Assay checks after the scorer returns and usage may already have been incurred. If the adapter reports usage and Assay then refuses to store the result, the error includes the incurred usage (`error.usage` with `--json`). Use a new label for a changed result under the same evaluator revision.

## `assay run <suite> --mode mock|replay|live`

Delegates a run to the project's own runner through its adapter, then stores what the runner wrote as `import` would. The adapter must offer `run` (see [adapters](adapters.md)). The runner is used as it always is and writes its own native files; Assay then reads them back through the adapter's `import`, so the files imported directly later are the same evidence and that import stores nothing.

- `--mode` (required) is `mock` or `replay` (never spend) or `live`. Anything else is a usage error. A live run needs **all** of: `--authorize-spend`, a positive `--spend-cap <usd>` (passed to the runner and recorded, as for `rescore`), and an adapter that declares it supports the project's spend control; an adapter that cannot spend offers no live mode. Otherwise it is refused (exit 10) with every reason that applies and runs nothing. A mock or replay run cannot spend, so spend flags given with one are not used, and the output says so.
- `--replay-from <location>` (repeatable; replay only, and required then) names the earlier runs a replay takes its results from: a configured source name, or a location the adapter reads. Assay imports each first, through the same checks as the runner's own files (valid records, exactly one source record, no operation already stated), so every replayed trial is linked to its original. **They stay in the store even if the run then fails**, and the failure says so: the earlier runs named in `--replay-from` were imported before the runner was called and remain, with how many records that added (in `--json`, `replayImported` on the error). A source that cannot be read or is not acceptable is exit 5 and nothing is written for it (every source is judged before any is written); a source that conflicts with what is already stored is exit 9, the conflicting version is kept beside the first-stored one as an import does, and the runner is not called.
- `--run-id <id>` asks for a run id when the runner lets it be chosen. `--output <path>` is where the runner writes (default: the adapter's own location; an adapter with none refuses). `--options <json|@file>` is adapter-specific data, not interpreted.
- `^C` stops the runner; it keeps what it captured and the run is reported as interrupted. A `^C` that arrives while a replay's earlier runs are still being read or imported, or just before the runner would start, means the runner is never called: the run is interrupted, says nothing was run and nothing was spent, and lists the earlier runs already imported (they stay stored); it exits 11 like any interrupted run. A second `^C` does not wait for the runner: it closes the store and prints what is known before exiting 130 (the outcome is interrupted; the runner reports usage only when it returns, so none was reported and a live run's spend is **unknown**, not zero; whether the store was in use, and where the runner's files are), as one object on stderr under `--json`.

The report gives the outcome, what evidence was retained, and recorded or unknown spend. `show` reports the stored attempt and replay lineage. An interrupted or failed run exits 11. An unfinished runner that writes only at the end can leave nothing to import.

A refusal before dispatch creates no store. An adapter that offers no `run` exits 4. An adapter that offers `run` but lacks the requested mode exits 10. A runner fault or unusable runner output exits 4 and stores none of the runner's evidence. Replay inputs already imported stay in the store. See the [run reference](../libs/run/README.md) for the lifecycle and failure guarantees.

## `assay export`

Writes the selected evidence, with its relationships, as one bundle in a local file, and prints a receipt of what is in it. It reads the store and writes only that file.

```sh
assay export --run 2030-03-01-alpha --to /private/place/evidence.json
assay export --assessment assessment:sha256:<id> --to ../evidence.json
assay export --all --to /private/place/everything.json --json
```

- **Selection (at least one, repeatable, combinable):** `--run <key>` (a run key or record id, as `show` takes it), `--assessment <id>` (a record id or a unique prefix of one), `--observation <id>` (a record id or a unique prefix, as `compare` and `show <run> --trials` print it), or `--all` (every stored run and assessment). Nothing is exported that was not named, but each thing brings what it needs to be read: a run brings all its observations (every stored version), their evaluations, and its assessments; an assessment brings its member evaluations, the observations they judged, the populations it supersedes, and its run; an observation brings its run, its output artifacts, and the observation it derives from.
- **Destination (exactly one):** `--to <path>` writes the file (a relative path is relative to the working directory); `--hosted <name>` names a hosted destination (below).
- **Where `--to` may point.** Not inside a git repository or an agent memory directory (judged on the path and on where it really lies through links), so evidence cannot be committed by accident; `--allow-inside-repository` says you meant it. Not over an existing file; `--overwrite` replaces it. The file is written owner-only through a temporary file, so a failure leaves no file and a reader never sees half a bundle. Both refusals exit 10 and write nothing.
- **What the bundle holds.** Every selected record exactly as stored (so a reader can recompute each id from its content), every stored version of every identity reached (both sides of a conflict travel together, marked), every exact-version reference between them (`member`, `supersedes`, `output`, `observation`, `derived_from`, `source`), the artifacts they name, the deleted copies, and a completeness section. Records import into an empty project of the same name and give the same history. Records are exported as stored, including the locators they were read from, which can name paths on this machine; where and when each import read a record is not exported. The same selection of the same store is the same bytes (`digest` in the receipt).
- **Artifacts are not copied.** Artifact bytes are never in the bundle. For each artifact the records name it states the custody and whether the bytes can be had now, verified when the bundle was built: `captured` or `referenced` (present and matching), `changed`, `missing`, `unverifiable`, or `deleted`. So the bundle is **self-contained only when no artifact is named**; otherwise the receipt says `NOT SELF-CONTAINED`, how many artifacts cannot be had as recorded, and lists them. A run an assessment names that is not stored is listed too (its configuration is not in the bundle).
- **The receipt** (text, or one JSON document with `--json`: the destination and size, `digest`, the selection, record, identity, and relation counts, each assessment with its members (original, amended, carried forward) and what it supersedes, the artifacts with their states, `selfContained`, and the notes) is read from the bundle itself.
- **A restricted project is refused (exit 6) before any name is resolved or anything is read**, with the stored reason; nothing is written. The restriction blocks export exactly as it blocks `show`.
- **A hosted destination** is a gate and nothing more. Without the project's opt-in for that name (`assay destination enable`, off by default) it is refused (exit 10) with the gate's reason, together with the restriction's when both apply (exit 6 then). With the opt-in it ends in "not implemented: no hosted transport exists" (exit 10): **nothing is read, written, or sent**, and Assay has no network code. Export to a local file instead.
- With no store: exit 8. A selection that names nothing, or no or two destinations, is a usage error (exit 2); a run, assessment, or observation that is not stored is exit 8.

## `assay delete <artifact-id>`

Deletes Assay's own copy of one artifact's bytes (`--reason <text>` is kept with the mark). Assay holds a copy only of an artifact whose custody is `captured`, in its copy area beside the store file (`assay show` states where); no command of this build captures one yet, so today this applies to what a capture step will leave. `<artifact-id>` is an artifact record id as `show --artifacts` prints it, or a unique prefix of at least four hex digits.

- The file is removed and the deletion recorded together. **No record is rewritten or removed**: the artifact record, the observations that name it, the evaluations and assessments after them, and every digest stay as they were. From then on every report shows the artifact as `deleted` (in `show`, in an export, in a reassessment, and in a comparison, which does not label what rested on it).
- Deleting again changes nothing and reports the first mark (`already_deleted` in `--json`; exit 0).
- **A referenced artifact is refused** (exit 10): it is the project's own file, kept where the project keeps it, and Assay never touches it. So is a captured artifact whose locator is not inside the copy area. Nothing outside the copy area is ever removed, and a symbolic link in it is removed as a link, never followed. An id that is not a stored artifact is exit 8, a malformed id exit 2, and a project with no store exit 8.
- It is allowed while the project is restricted, given the artifact's whole id (finding one by a prefix reads evidence, which a restriction refuses, exit 6): removing a copy reveals nothing.
- There is no command that deletes stored records one by one or the whole store. Other records refer to a record by its digest, so a single one cannot be removed without rewriting or orphaning the rest. To delete everything Assay holds for a project, remove its store file and its `.captured` directory (see [store](store.md)).

## `assay destination enable <name>` and `assay destination disable <name>`

The project's opt-in for a hosted destination, by name. **Off by default**, per project (each project has its own store), and shown by `assay show` and `assay list`. `enable` takes `--reason <text>`, kept with the opt-in; enabling one that is already enabled changes nothing: it keeps its first date and its first reason, and a `--reason` given again is ignored. `disable` reports whether it had been enabled. Both are allowed while the project is restricted (the opt-in is project state, not evidence); `enable` creates the store when there is none, `disable` does not.

The opt-in is what the dispatch gate reads: an adapter whose `rescore` or `run` would send evidence to a hosted destination of that name is refused without it and can be dispatched with it, behind the rest of the gate (protocol, restriction, spend authorization). It is also what `export --hosted <name>` checks. Enabling grants no transport: Assay has none, and an export to a hosted destination still sends nothing.

## `assay restrict --reason <text>` and `assay unrestrict`

`restrict` marks the project's evidence as access-restricted with a stated reason; `list`, `show` of evidence, `compare`, `rescore`, `run`, and `export` then refuse (exit 6) and print the reason (`rescore` and `run` before they load the adapter or read any evidence, `export` before it resolves a name). `show` with no argument still states the restriction, and `delete` and `destination` still work. `unrestrict` lifts it. See [store](store.md).

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success, including a comparison whose result is flagged. |
| 1 | Unexpected error. |
| 2 | Invalid command, arguments, options, or selection. |
| 3 | Missing or invalid project configuration. |
| 4 | Adapter load, contract, runner, scorer, or invalid output error. |
| 5 | Unsupported or malformed source, including a replay source. |
| 6 | Project access is restricted. |
| 7 | Store is unusable or needs an upgrade. |
| 8 | Named evidence or a required store was not found. |
| 9 | Evidence was stored with conflicts. For a conflicting replay source, the runner was not called. |
| 10 | Operation refused by the gate, the adapter, or an evidence or destination check. Previously imported replay inputs may remain. |
| 11 | Run interrupted or failed. The report states what survived. Takes precedence over 9. |
| 130 | Second interrupt during `run`. |
