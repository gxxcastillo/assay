# @assay/results

The research-results format, version `research-results/1`: what a research script writes at the end of a run so that its project's adapter can import it, per case as well as in totals. This library holds the types, a strict reader that verifies every listed file, and the mapping into records. Consumers reach it as `@assay/sdk/results`. It needs only the file system, so it loads outside Bun.

Three parties, and only the middle one is here:

- The **producer** (a project's script) turns its native outputs into this format.
- The **library** reads, checks and maps it. It names no project and has no per-project branch.
- The **adapter** (the project's) says what it accepts (a `ResultsDeclaration`), recognizes the source among its other sources, and owns its comparison policy.

Two invented examples are in [examples](examples): `per-case` (two arms over the same questions, each scored by two rules) and `aggregate-only` (totals for three predictors over one population), with the declarations an adapter would pass for them in [examples/declarations.ts](examples/declarations.ts). [examples/adapter.ts](examples/adapter.ts) is an adapter over them for `assay import`.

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

One manifest is one execution.

## The manifest

Every object has exactly these fields; any other is refused. The free JSON of `configuration` and `settings` may nest at most 64 objects and arrays one inside another (`too_deep`). "Known" is `{"state": "known", "value": ...}` or `{"state": "missing", "reason": "..."}`. A "name" is up to 200 letters, digits and `. _ : / + @ = , ~ -`, starting with a letter or digit, with no spaces.

| Field | Holds |
| --- | --- |
| `formatVersion` | `"research-results/1"`. Judged before anything else is interpreted. |
| `executionId` | name. Saved by the producer before or at execution (for an existing run, its run directory's id). Never made at import. |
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
| `warnings` | optional `{code: name, message}`: limits the producer states; they become run warnings. The codes `assembled_after_execution`, `per_case_data_unavailable` and `no_calls_recorded` are the library's. |
| `notes` | optional text. Stays in the manifest; copied into no record. |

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
- `outcome` is `completed`, `failed`, `skipped` or `interrupted`. A failed case has an `errorCode` (a name); a completed one has none; only a completed one has verdicts.
- `scenarioDigest` and `expectationDigest` are Known digests; the reason for a missing one is a name.
- `evidence` (optional) names listed artifacts that hold the case's saved evidence. They become the observation's outputs, which `assay show` lists and verifies as that trial's evidence. A listed file no case names, and the manifest, are shown as shared files of the run: with the run and its assessments, not with a trial.
- A criterion state is `passed`, `failed`, `not_evaluated`, `inapplicable` or `error`. `not_evaluated` means waiting for a judgment and counts as pending review; use `inapplicable` where there is nothing to judge.
- There is no field for message text, quotations or other values. Model readings reused across cases are recorded in a referenced file keyed by case, not as calls.

An arm with fewer lines than `expectedCases`, or a case without a verdict for a scoring rule, shows as unassessed. More lines than expected is refused, and so is an assessed arm with no line at all (see [Limits](#limits)).

## What the project declares

For each protocol: the `suite`, the `revisions` read, whether `cases` are allowed, the `criteria`, what the scenario digests cover, and the `metrics` (name, unit, direction, aggregation). A metric may add:

- `denominator`: the name of the count metric that holds its denominator. Metrics of one assessment naming the same one must state the same number. A computed value has a denominator above zero, and a count does not exceed it; a rate lies between 0 and 1.
- `criterion`: the metric is the number of cases that passed that criterion, or that number over the denominator. With case lines, a case is judged on it when its verdict for the scoring rule has the criterion `passed` or `failed`. The denominator must lie between the number judged and `expectedCases`, whether the value is computed or not. A computed value must equal what the lines give, and where no case was judged it must be `uncomputable`: a count or rate of 0 would read as a measurement. So a scorer that counts failed cases as wrong still cannot state 0 when no case completed. Totals-only results have no lines to check either against.

## Refusals

Another `formatVersion` throws `UnsupportedSourceVersionError`. Everything else throws `ResultsFormatError`, a `SourceFormatError` whose `issues` are `{path, code}`: field paths such as `assessments[1].metrics[0].name` or `cases.line[3].verdicts[0].criteria[0].criterion` and codes such as `unknown_field`, `unknown_metric`, `unknown_criterion`, `duplicate`, `inconsistent_denominator`, `unsafe_path` or `digest_mismatch`. No message quotes a value, an unknown key, or a listed path from the source (the location given is named). The project's protocol and case rules are applied before any listed file is opened.

A listed path that is not a regular file (a directory or a pipe, say) is refused without waiting on it. A listed file that no longer matches its digest or size is refused; it is never re-listed by the reader. A changed manifest imported again is a conflict, and after import a changed file shows as `changed`.

## Limits

- Duplicate member names within one JSON object, in the manifest or a case line, are not detected: the last one wins.
- Containment covers the text of a path and symbolic links, not hard links: a hard link inside the directory to a file outside it is read as a file inside.
- Listed paths are compared as strings. Case variants on a case-insensitive file system, or a symbolic link to another listed file inside the directory, can list one file twice.
- In results with cases, an assessed arm with zero case lines refuses the whole import (`no_cases`), the other arms included.

## Records

One `source` (identity: the system and `research-results:<executionId>`; digest: the manifest's), one run (native key: the `executionId`) with its arms and warnings, an artifact for the manifest, the case lines and each listed file (scope: the `executionId`; name: the path), then observations, evaluations (one per case and scoring rule) and assessments.

- The case id is the scenario id and each assessment names one arm, so `compare` pairs cases across arms.
- Observations have no calls and no `derivedFrom`: their origin is `none` and each counts as one independent repetition. Reports total this as zero: `show` prints 0 calls and $0 billed for the run, which is not a measurement, and the run warning `no_calls_recorded` says so. Cases that share inputs or reused readings are not independent samples; a producer says so in a warning.
- Totals only: assessments have no members, `expectedTrials` is `missing`, the run warns `per_case_data_unavailable`, and a denominator is a metric, not a number of trials. `compare` computes no delta unless both sides state the same dataset, expectation version and context or protocol.
- With cases paired, `compare` computes the deltas and lists the case changes under any of these differences. A different context or protocol, or a scorer difference the comparison policy does not accept, flags the comparison incomparable and nothing is labelled. A different dataset or expectation version flags it only incomplete: a case whose scenario or expectation digest differs is not labelled, and no aggregate metric is.
