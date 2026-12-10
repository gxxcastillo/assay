# @assay/results

The research-results format, version `research-results/1`: what a research script writes at the end of a run so that its project's adapter can import it, per case as well as in totals. This library holds the types, a strict reader that verifies every listed file, and the mapping into records. Consumers reach it as `@assay/sdk/results`. It needs only the file system, so it loads outside Bun.

Three parties, and only the middle one is here:

- The **producer** (a project's script) turns its native outputs into this format.
- The **library** reads, checks and maps it. It names no project and has no per-project branch.
- The **adapter** (the project's) says what it accepts (a `ResultsDeclaration`), recognizes the source among its other sources, and owns its comparison policy.

Two invented examples are in [examples](examples): `per-case` (two arms over the same questions, each scored by two rules) and `aggregate-only` (totals for three predictors over one population), with the declarations an adapter would pass for them in [examples/declarations.ts](examples/declarations.ts). [examples/adapter.ts](examples/adapter.ts) is an adapter over them for `assay import`.

## Checking a manifest before import

A producer can check a saved manifest before any adapter accepts its protocol:

```sh
assay check <directory-or-manifest> [--json]
```

The same check is `checkResultsManifest(location): void` from `@assay/sdk/results`. It returns when the manifest passes and throws `ResultsFormatError` for every refusal of the source. It takes no declaration, reads `research-results.json` and no other file, and looks only at the format version and the schema. The format has rules beyond the schema, which an import checks.

Passing is not acceptance. An import still checks:

| Pending check | What it covers |
| --- | --- |
| `manifest_consistency` | What the manifest's parts say about each other and about the declaration, including valid arm references and unique, contained evidence paths. Also the format's other rules beyond the schema, such as no reserved warning code, `model` and `prompt` for an `ai` evaluator, a valid `settings.protocol.generic_rescore`, and `expectedCases` when there are cases. |
| `protocol_acceptance` | Whether the adapter accepts the protocol, its revision, and per-case results. |
| `case_consistency` | The case lines, and their agreement with the manifest. |
| `referenced_file_verification` | Each listed file's presence, containment through links, size and digest. |

An adapter can also refuse a directory that holds more than one source it recognizes (`ambiguous_source`); this check does not look for other sources.

## Using it in an adapter

```ts
import { CONTRACT_VERSION, defineAdapter, known } from "@assay/sdk";
import { RESULTS_FORMAT_VERSION, findResults, importResults, resultsMetrics } from "@assay/sdk/results";
import type { ResultsDeclaration } from "@assay/sdk/results";

const declaration: ResultsDeclaration = {
  adapter: { name: "my-project", version: "1.0.0", system: "my-project" },
  protocols: {
    "reading-study": {
      suite: "reading-study",
      revisions: ["1"],
      cases: "allowed", // "refused" for cases that may not be imported
      criteria: ["exact", "cited"],
      scenarioDigestCovers: known(["input", "expectation"]),
      metrics: [
        {
          name: "casesExact",
          unit: known("cases"),
          direction: "higher_is_better",
          aggregation: "count",
          denominator: "casesInScope",
          criterion: "exact",
        },
      ],
    },
  },
};

export const adapter = defineAdapter({
  // ...the adapter's other fields
  contractVersion: CONTRACT_VERSION,
  sourceVersions: [...OWN_VERSIONS, RESULTS_FORMAT_VERSION],
  metrics: [...OWN_METRICS, ...resultsMetrics(declaration)],
  async import(request) {
    const results = findResults(request.location, { otherSources: ["run.json"] });
    return results === undefined ? importOwn(request) : importResults(request, declaration);
  },
});
```

- `findResults(location, { otherSources })` returns the manifest's directory when `location` is that directory or the manifest in it, and undefined otherwise. A directory holding the manifest and a file named in `otherSources` is refused as `ambiguous_source`. It reads nothing.
- `readResults(location, declaration)` returns the checked manifest and case lines; `resultsRecords(results, { project, importedAt }, declaration)` maps them. `importResults(request, declaration)` is both, and is what an `import` returns. Use the two steps to judge something the format does not (a fixed set of arms, say) between them.
- `resultsMetrics(declaration)` lists every metric the declaration can put on a record, denominators included. Names must not repeat the adapter's other metrics.
- The adapter's `capabilities.scenarioDigestCovers` must equal what the protocols that allow cases declare.

## The directory

`research-results.json`, a regular file, plus every file it lists. Listed paths are relative to the manifest's directory, use `/`, have no `.`, `..` or empty segment, and resolve inside that directory even through symbolic links. A producer whose evidence lives elsewhere writes or copies what is to be referenced into the directory, or lists an index of digests it keeps there. Files are referenced, never copied into Assay.

One manifest is one delivery about one execution: the execution's own results, or an [addition](#adding-to-a-recorded-execution) to them.

## The manifest

Every object has exactly these fields; any other is refused. The free JSON of `configuration` and `settings` may nest at most 64 objects and arrays one inside another (`too_deep`). "Known" is `{"state": "known", "value": ...}` or `{"state": "missing", "reason": "..."}`. A "name" is up to 200 letters, digits and `. _ : / + @ = , ~ -`, starting with a letter or digit, with no spaces.

| Field | Holds |
| --- | --- |
| `formatVersion` | `"research-results/1"`. Judged before anything else is interpreted. |
| `executionId` | name. Saved by the producer before or at execution (for an existing run, its run directory's id). Never made at import. |
| `addition` | optional name. Only a manifest that [adds to an execution](#adding-to-a-recorded-execution) states it. |
| `protocol` | `{name, revision}`: names the project declares. |
| `assembled` | `"at_execution"` or `"after_execution"`; the latter puts a warning on the run. |
| `question` | Known text. |
| `startedAt` | Known ISO 8601 time with a zone. |
| `completion` | Known `completed`, `interrupted` or `failed`. |
| `sourceState` | `{commit: Known text, dirty: Known boolean, changedPaths: Known list}`, as captured at execution. A commit worked out afterwards is `missing` here and may be described in `notes`. |
| `dataset` | Known `{id, digest?}`. |
| `configuration` | Known JSON. |
| `arms` | at least one `{armId: name, label?, configuration: Known JSON}`. |
| `assessments` | at least one, below. |
| `artifacts` | `{role: name, path, digest: "sha256:<64 hex>", size}` each. |
| `cases` | optional `{path, digest, size}` of the case lines. Without it the results are totals only. |
| `warnings` | optional list of `{code: name, message}`, each `code` once: limits the producer states; they become run warnings. The codes `assembled_after_execution`, `per_case_data_unavailable` and `no_calls_recorded` are the library's. |
| `notes` | optional list of text. Stays in the manifest; copied into no record. |

An assessment is one arm under one scoring rule:

| Field | Holds |
| --- | --- |
| `armId`, `scoring` | the arm, and the scoring rule's name (the assessment's label). The pair is unique. |
| `evaluator` | `{id, revision, kind: "deterministic" \| "human" \| "ai", model?, prompt?}`; `ai` states both. Two scoring rules may not share an `id` and `revision`. |
| `implementation` | Known text: the commit, or a digest of the scripts, that scored. |
| `expectationVersion` | Known text. |
| `settings` | `{context?: object, protocol?: object}`: what must be equal for two assessments to be compared. A stated `protocol` has `generic_rescore` `"permitted"` or `"refused"`. |
| `expectedCases` | with `cases` only, and then required: how many cases the arm should have, the same for each of its scoring rules. |
| `metrics` | `{name, value, denominator?}` each. `value` is `{"state": "computed", "value": number}` or `{"state": "uncomputable", "reason": "..."}`. `denominator` is stated exactly when the project declares one for the metric. |

Free text in the manifest (`question`, labels, `configuration`, `settings`, reasons, warning messages) is copied into records, so it holds no private values.

## The case lines

JSON Lines, one line per arm and case:

```json
{"armId":"model-a/shared","caseId":"q2/w1","outcome":"completed","scenarioDigest":{"state":"known","value":"sha256:..."},"evidence":["evidence/answers.jsonl"],"verdicts":[{"scoring":"strict","expectationDigest":{"state":"known","value":"sha256:..."},"criteria":[{"criterion":"exact","state":"failed"}]}]}
```

- `caseId` is a name, the same in every arm that ran the case: it is what pairs cases across arms.
- `outcome` is `completed`, `failed`, `skipped` or `interrupted`. A failed case has an `errorCode` (a name); a completed one has none; a skipped or interrupted one may have one.
- `verdicts` is required on every row, as a list of `{scoring, expectationDigest, criteria}`; it is `[]` for a case that did not complete. A verdict's `criteria` has at least one `{criterion, state}`.
- `scenarioDigest` and `expectationDigest` are Known digests; the reason for a missing one is a name.
- `evidence` (optional) names listed artifacts that hold the case's saved evidence. They become the observation's outputs, which `assay show` lists and verifies as that trial's evidence. A listed file no case names, and the manifest, are shown as shared files of the run: with the run and its assessments, not with a trial.
- A criterion state is `passed`, `failed`, `not_evaluated`, `inapplicable` or `error`. `not_evaluated` means waiting for a judgment and counts as pending review; use `inapplicable` where there is nothing to judge.
- There is no field for message text, quotations or other values. Model readings reused across cases are recorded in a referenced file keyed by case, not as calls.

An arm with fewer lines than `expectedCases`, or a case without a verdict for a scoring rule, shows as unassessed. More lines than expected is refused, and so is an assessed arm with no line at all (see [Limits](#limits)).

## Adding to a recorded execution

A producer that scores an execution again writes another manifest with the same `executionId` and an `addition`: a name for this one delivery. Without the field, a second manifest is a changed copy of the first, and importing it is a conflict. With it, the import adds the new scoring to the same run and trials and reports no conflict, while anything that disagrees with stored evidence is still reported as one.

A reader from before the field existed refuses a manifest that states it, as `unknown_field`.

### What the producer writes

An addition is self-contained: it is read on its own, without the first results, and can be imported into an empty store, before or after them. It goes in a directory of its own.

- **The execution as first written.** The same `executionId`, `protocol`, `assembled`, `question`, `startedAt`, `completion`, `sourceState`, `dataset`, `configuration`, `arms` and `warnings`. `assembled` still describes how the execution was recorded, not when the addition was written. `notes` reach no record and may differ.
- **The same cases.** With case lines in the first results, every row again, with the same `outcome`, `errorCode`, `scenarioDigest` and `evidence`. Without them, none: adding totals to per-case results, or the reverse, is a conflict on the run.
- **The new scoring only.** The assessments being added, and in each case row their verdicts.
- **Trial outputs.** Every file a case names in `evidence`, at the same relative path, with the same role and bytes.
- **Its own files.** New judgment files and whatever else the scoring needs, listed as shared evidence. The first results' shared files stay in their directory.

The [containment rules](#the-directory) are the same, so an addition needs its own copy of every trial output it names. Copying private media is never a default: "Private media is referenced rather than copied by default; copying it is an explicit choice" ([evidence expectations](../../spec/requirements.md#evidence-expectations)). Without that approval the producer cannot write an addition that needs those copies.

Keep an addition unchanged once it may have been imported: other bytes under the same `addition` are a conflict. Publish a correction under a new `addition` name. What it states differently about an assessment already recorded (same arm, evaluator `id` and `revision`, and `scoring`) or about a trial's verdict under it is a conflict, so a revised scoring rule takes a new evaluator `revision`, and a new `scoring` name wherever the consuming project's rules ask for one. The reader checks that evaluators and scoring rules are consistent within one manifest only; across a run's manifests that is the producer's to keep.

The project's declaration of a protocol revision stays as it was for what it already declares: its suite, what scenario digests cover and the meaning of each metric are part of the records. A metric or criterion the new scoring needs is added to that same revision, since another `protocol` revision makes the run differ.

The set of cases is not checked across deliveries, so restate exactly the same case rows. A row that is extra, or whose `caseId` is misspelled, adds a trial to the recorded run with no conflict. A dropped row is silent too. A file is a trial output only because a case row in this manifest names it, so if the addition still lists a dropped row's files, they are stored as the addition's own files, again with nothing conflicting.

### Names in the records

For readers of stored records and authors of adapters:

| | Execution's own results | Addition |
| --- | --- | --- |
| Source id | `research-results:<executionId>` | `research-results-addition:` and the JSON array `[executionId, addition]` |
| Name of a file some case row names in `evidence` | its path | its path |
| Name of the manifest, the case lines and every other listed file | its path | `//research-results-addition:` and the JSON array `[addition, path]` |

The arrays are written as `JSON.stringify` writes them, with no spaces. An artifact's scope stays the `executionId` and its locator the real relative path. `@assay/sdk` exports the functions that build and recognize these names (`additionSourceId`, `additionArtifactName`, `additionOfSource`).

These prefixes are reserved. Only research results, mapped by the shared reader, may use a source id that starts with `research-results:`. Any other kind of source an adapter imports must also use no source id that starts with `research-results-addition:` and no artifact name that starts with `//research-results-addition:`. A listed path cannot start with `//`.

## What the project declares

For each protocol: the `suite`, the `revisions` read, whether `cases` are allowed, the `criteria`, what the scenario digests cover, and the `metrics` (name, unit, direction, aggregation). A metric may add:

- `denominator`: the name of the count metric that holds its denominator. Metrics of one assessment naming the same one must state the same number. A computed value has a denominator above zero, and a count does not exceed it; a rate lies between 0 and 1.
- `criterion`: the metric is the number of cases that passed that criterion, or that number over the denominator. With case lines, a case is judged on it when its verdict for the scoring rule has the criterion `passed` or `failed`. The denominator must lie between the number judged and `expectedCases`, whether the value is computed or not. A computed value must equal what the lines give, and where no case was judged it must be `uncomputable`: a count or rate of 0 would read as a measurement. So a scorer that counts failed cases as wrong still cannot state 0 when no case completed. Totals-only results have no lines to check either against.

## Refusals

In `readResults`, and so in an import, another or a missing `formatVersion` throws `UnsupportedSourceVersionError`. `checkResultsManifest` has no adapter to name, so it throws `ResultsFormatError` with the one issue `{path: "formatVersion", code: "unsupported_version"}`; its message states the supported version and not the one supplied. Everything else throws `ResultsFormatError`, a `SourceFormatError` whose `issues` are `{path, code}`: field paths such as `assessments[1].metrics[0].name` or `cases.line[3].verdicts[0].criteria[0].criterion` and codes such as `unknown_field`, `unknown_metric`, `unknown_criterion`, `duplicate`, `inconsistent_denominator`, `unsafe_path` or `digest_mismatch`. No message quotes a value, an unknown key, or a listed path from the source (the location given is named). The project's protocol and case rules are applied before any listed file is opened.

A listed path that is not a regular file (a directory or a pipe, say) is refused without waiting on it. A listed file that no longer matches its digest or size is refused; it is never re-listed by the reader. A changed manifest imported again, without a new `addition` name, is a conflict, and after import a changed file shows as `changed`.

## Limits

- Duplicate member names within one JSON object, in the manifest or a case line, are not detected: the last one wins.
- Containment covers the text of a path and symbolic links, not hard links: a hard link inside the directory to a file outside it is read as a file inside.
- Listed paths are compared as strings. Case variants on a case-insensitive file system, or a symbolic link to another listed file inside the directory, can list one file twice.
- In results with cases, an assessed arm with zero case lines refuses the whole import (`no_cases`), the other arms included.

## Records

One `source` (identity: the system and `research-results:<executionId>`, or an addition's [own id](#names-in-the-records); digest: the manifest's), one run (native key: the `executionId`) with its arms and warnings, an artifact for the manifest, the case lines and each listed file (scope: the `executionId`; name: the path, except for an addition's [own files](#names-in-the-records)), then observations, evaluations (one per case and scoring rule) and assessments.

- The case id is the scenario id and each assessment names one arm, so `compare` pairs cases across arms.
- Observations have no calls and no `derivedFrom`: their origin is `none` and each counts as one independent repetition. `show` and `list` display calls, cost and origin as missing, and give the run warning `no_calls_recorded` the message "Call counts and billed cost are unavailable for this research result." Their JSON keeps numeric totals beside `callsRecorded: false`. If another source has stored trials with calls under the same run identity, the run's calls are reported instead. The stored warning is unchanged, so raw export and `compare` show the message as it was imported. Cases that share inputs or reused readings are not independent samples; a producer says so in a warning.
- Totals only: assessments have no members, `expectedTrials` is `missing`, the run warns `per_case_data_unavailable`, and a denominator is a metric, not a number of trials. `compare` computes no delta unless both sides state the same dataset, expectation version and context or protocol.
- With cases paired, `compare` computes the deltas and lists the case changes under any of these differences. A different context or protocol, or a scorer difference the comparison policy does not accept, flags the comparison incomparable and nothing is labelled. A different dataset or expectation version flags it only incomplete: a case whose scenario or expectation digest differs is not labelled, and no aggregate metric is.

### Inspecting shared files

`show <run>` includes shared files from the run's own delivery and additions imported for that exact run version under the same adapter `system`. It verifies each shared file where a delivery that brought it was read. Within that view, a file is a trial output if a displayed observation names it, or if every included delivery that brought it also brought an observation naming it. One delivery naming a file as an output does not erase another delivery's shared use of the file.

When the base results are imported after an addition, the run view includes the base delivery if it brought the same run version under the same `system`. For delivery and shared-file conflicts, `show <run>` and `list` use the same scope as the run's shared files.

`show <assessment>` lists the shared files from the delivery that first stored that assessment. For an assessment first stored from an addition, it also reports conflicts in that addition's source and files, regardless of the adapter `system`. An identical assessment in a later delivery keeps its original association.
