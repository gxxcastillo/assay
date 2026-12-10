# Adapters and the conformance suite

An adapter translates one project's saved files into Assay records. It lives in the consuming repository, next to the code that knows the project's formats, and is named by the project's [configuration](configuration.md). Assay ships no adapter for a real project.

## What an adapter is

An adapter declares its name, version, source system, supported source versions, capabilities, and metric definitions. `defineAdapter` checks its contract version and declaration, throwing `IncompatibleContractError` or `InvalidAdapterError`. See the [record model](../libs/records/README.md) for the data it returns.

Leave store access to Assay. The dispatch gate relies on your declarations. Make paid calls only from an operation that declares `canSpend: true`, and send evidence to a hosted service only when the operation declares that hosted `destination`.

A module exports the adapter, or a factory for one:

```ts
import { CONTRACT_VERSION, defineAdapter } from "@assay/sdk";

export default defineAdapter({
  name: "my-adapter",
  version: "1.0.0",
  contractVersion: CONTRACT_VERSION,
  system: "my-project",
  sourceVersions: ["1", "legacy"],
  capabilities: { /* operations, origins, capture, scenarioDigestCovers */ },
  metrics: [ /* name, unit, direction, aggregation */ ],
  async import(request) {
    /* read request.location; return { sourceVersion, records } */
  },
});
```

The SDK testing entry point includes `referenceAdapter` and synthetic fixture builders.

Source ids that start with `research-results-addition:` and artifact names that start with `//research-results-addition:` are reserved for [additions to research results](../libs/results/README.md#names-in-the-records); no other kind of source may use them. Source ids that start with `research-results:` are likewise reserved: only research results, mapped by the shared reader, may use them.

### Import duties

- Declare `import: { canSpend: false }` and read one source at `request.location`. Refuse an unsupported source version with `UnsupportedSourceVersionError` before interpreting its evidence. Use `legacy` for a source without a format version.
- Return `{ sourceVersion, records }` as plain data. Use stable source identities and the supplied import time. Put the location you read in the source record's `locator` and make each referenced artifact's locator relative to it. Assay uses that location to verify the files and validates and commits the batch.
- Use `missing(reason)` for absent provenance and a cost state of `unknown` when an individual call's cost was not recorded. Declare what scenario digests cover, or say that it is unknown. Carry warnings such as a dirty working tree or an unsigned question bank on the run.
- Attribute imported scores to the scorer revision recorded by the source. A run header commit can supply that attribution when it identifies the scorer; otherwise keep it unknown. Import human-review amendments as new evaluations and assessments linked to what they supersede. Changes also conflict with an earlier source version if they change bytes covered by that source's digest.

## The conformance suite

The conformance suite is one set of checks every adapter must pass. It registers `bun:test` tests that run the adapter against fixtures you invent and a real SQLite store in a temp directory. It checks that the adapter:

- declares a compatible contract version and capabilities;
- emits valid records, named by the source's own identities (never generated ids, paths, or times);
- keeps its records within its declaration;
- refuses a source version it does not read;
- is a no-op when the same source is imported again;
- yields one execution when the same source is read from two locations;
- emits the same records every time;
- and, when you supply a way to alter a source, keeps an altered copy as a conflict;
- and, only if it declares `assess`, passes seven more checks (see [Offering `assess`](#offering-assess)), and, only if it declares `run`, four more (see [Offering `run`](#offering-run)).

Fixtures must be invented data, never real evidence.

A consuming repository runs it from a test file:

```ts
import { registerConformance } from "@assay/sdk/testing";
import { adapter } from "../src/adapter";

registerConformance(adapter, {
  valid: (directory) => {
    const run = writeMyRun(directory); // write an invented source under `directory`
    return { location: run.path, runs: [run.key], observations: run.observationKeys };
  },
  unsupportedVersion: (directory) => writeMyRunWithNewVersion(directory).path,
  alter: (location) => tamper(location), // optional
});
```

then `bun test`.

## Offering `assess`

`assess` rescores saved outputs with the project's own scorer and returns the records of a NEW assessment. Offer it only if the project can score saved outputs without writing to its run directory. Assay does the rest: it reads the saved evidence from its store, runs the dispatch gate, verifies the output artifacts, hands you the verified evidence, checks what you return, and stores it beside the original with an attempt record. You never see the store or the source files.

Declare it and implement it together (`defineAdapter` refuses one without the other):

```ts
capabilities: {
  operations: {
    import: { canSpend: false },
    // A local deterministic scorer needs only canSpend. A model-based one also says whether it honors the
    // project's spend control, and where it sends evidence (default local).
    assess: { canSpend: false },
    // assess: { canSpend: true, spendControl: "supported", destination: { kind: "hosted", name: "judge-cloud" } },
  },
  /* origins, capture, scenarioDigestCovers */
},
async assess(request) {
  // request.trials[i].outputs[j].bytes() reads a verified artifact; request.trials[i].judged is the
  // evaluation the assessment being rescored holds for that trial.
  return { records: [...evaluations, assessment] /*, usage (required when canSpend) */ };
},
```

What `assess` must do:

- **Read only what you are handed.** The records are frozen copies of saved evidence; read artifacts only through `bytes()`, which re-checks the digest over the bytes it returns and throws if the file changed after verification. Do not swallow that error and score anyway. Never read the source files, the store, or a clock (`request.assessedAt` is the time), and be deterministic when the scorer is.
- **Refuse what the project forbids.** Throw `AssessRefusedError(reason)` for a scorer you do not offer or a protocol your project enforces beyond what the evidence states. Assay already refuses a locked evaluation from `settings.protocol.generic_rescore` (`"refused"`, with `refusal_reason`) and a `locked_evaluation_protocol` run warning, so a project whose evidence states its protocol that way needs nothing more. If your records state a `settings.protocol` at all, make it an object with `generic_rescore` (`"permitted"` or `"refused"`): any other shape is refused as an unreadable protocol.
- **Return a new assessment.** Exactly one assessment and its evaluations, nothing else, with no `source` link (Assay adds it): the same suite, run, and arm as `request.basis`; `label` equal to `request.label`; every member `basis: "original"` and no `supersedes`; each evaluation names exactly the observation version in `request.trials` it judged (`observation`) and its identity (`trial`); and a `sourceEvaluationId` that cannot collide with the original's (derive it from the label and the trial).
- **Account for every trial you were handed.** `request.trials` is the whole population in scope. Each trial must be a member of the assessment (an evaluation of it) or be listed in the assessment's `settings.unassessed` as a plain JSON array of `{ trial, reason }`, where `trial` is the trial's `identity` and `reason` says why it was not scored (it did not complete, it saved no output, the original did not judge it). A trial in neither is refused, so is an unknown or repeated trial, a trial listed that is also a member, and an assessment with no member at all. Omit the key when every trial is scored.
- **State your own scorer.** One evaluator for the assessment and every evaluation: deterministic (or ai, for an adapter that can spend), with `scorerCommit` known and `settings.scorer` giving `{ commit, dirty, changedPaths? }` for the scorer's own code, never the run's commit. Record the expectations you scored against (`expectations` on each evaluation, `expectationVersion` on the assessment) and your settings.
- **Report usage if you can spend.** `usage: { calls, inputTokens?, outputTokens?, cost }` (zero calls included), and record `model` and `prompt` on an ai evaluator. If `request.spend.capUsd` is present, honor it; an adapter that cannot declares `spendControl: "unsupported"` and Assay will not dispatch it. A deterministic adapter must not report usage.

Add `assess` to your conformance fixtures so the suite knows which scorer to ask for:

```ts
registerConformance(adapter, { valid, unsupportedVersion, alter, assess: { evaluator: { id: "gates", revision: "4" } } });
```

The seven checks: the records are accepted by the store; equal input gives equal records; the request is not mutated; altered bytes are refused (or never scored; the check alters a copy of your valid source of its own, so it never touches your fixtures); every handed trial is scored or listed as unassessed with a reason; the assessment is new, with its own evaluator identity; and usage is present exactly when `canSpend` is declared. `@assay/sdk/testing` has a reference `assess` (a deterministic rescore under corrected checks) and `syntheticJudgeAdapter` (a spending, model-style scorer that calls nothing, for proving gating and recording).

## Offering `run`

`run` delegates to the project's own runner. Offer it only if the project has a runner that Assay may start and that writes files your `import` already reads. The runner is used as it always is; `run` says where its files are and how the run ended. Assay does the rest: it checks the request, runs the dispatch gate, calls you, checks what you return, reads the files back through your own `import`, and stores them with an attempt record. You never see the store, and you return no records.

Declare at least one supported mode and include the live origin when the runner can spend. The declaration and the method must both be present:

```ts
capabilities: {
  operations: {
    import: { canSpend: false },
    // A runner that cannot spend offers mock and replay runs only. One that can also says whether it
    // honors the project's spend control, and then needs the live origin among its origins.
    run: { canSpend: true, spendControl: "supported" },
  },
  origins: ["live", "mock", "replay"], // the modes offered follow these; capture says when evidence is persisted
  capture: "incremental", // or "end_of_run"
},
async run(request) {
  // request: { project, suite, mode, capUsd?, runId?, output?, replayFrom?, options, signal? }
  return { outcome: "completed", locations: [runDirectory], summary: {}, warnings: [] /*, reason, usage */ };
},
```

What `run` must do:

- **Honor the mode.** A `mock` or `replay` request never makes a live call, and the records your `import` yields for its files carry that origin (Assay refuses files that do not). A `live` request arrives only authorized, with `capUsd` (a positive number the person supplied), and only for an adapter that declares `spendControl: "supported"`. Honor the cap, or throw a `RunRefusedError` before spending; never run a live request uncapped.
- **Replay from what you are given.** `replayFrom` is a list of your own locations (opaque to Assay). Assay has already imported each through your `import` (and judged it as it judges your runner's own files: valid records, exactly one source record, no operation stated), so your replay's `import` must emit `derivedFrom` for each replayed trial, linking it to its original observation, and a replay of a trial with no saved result fails that trial (it does not call anything).
- **Write where you are told.** `output` is the directory to write your run directory under; without one use your own default location, or throw a `RunRefusedError` if you have none. Honor `runId` when your runner lets it be chosen. Do not overwrite an existing run.
- **Report how it ended.** `outcome` is `completed`, `interrupted` (stopped, or `signal` aborted), or `failed`, with a `reason` for the last two. `locations` are the run directories your `import` accepts: one at least for a completed run. For an unfinished run with `capture: "incremental"` report what you wrote (Assay imports it and the stored run says it did not complete). With `capture: "end_of_run"` an unfinished run persisted nothing; report none, and Assay says nothing was preserved. Do not report files you did not persist.
- **Report usage if you can spend.** `usage: { calls, inputTokens?, outputTokens?, cost }` (zero calls included), required when `canSpend` and absent otherwise. A mock or replay run's cost is `not_billed`. A paid call dispatched whose outcome is not known makes the cost `unknown` with a reason; it is never zero. Your records must say it too: a call with status `unknown` for the call whose outcome was not recorded.
- **Throw only what you mean.** A thrown `RunRefusedError(reason)` is a refusal (the project's rules, a suite you do not know). Any other throw is reported as a fault in the runner, and a live run's spend as unknown.

Add `run` to your conformance fixtures so the suite knows what to run (a suite and options that make a small, fast, invented mock run):

```ts
registerConformance(adapter, { valid, unsupportedVersion, alter, run: { suite: "answers", options: { scenarios: 2 } } });
```

The four checks: `run` is declared consistently (the method and the declaration agree; a runner that can spend says whether it honors spend control); a mock run completes, its output imports, a second import and an import of a copy are no-ops, and no call of a mock run has another origin; a live request is refused by the gate before the runner is called unless it is authorized, capped, and supported (the suite never makes a live request of your adapter, so it spends nothing); and a replay with nothing to replay from is refused by your runner. Not checked: the cap and abort behavior of a live run, a replay's links to its originals, and unfinished runs. `@assay/sdk/testing` has a reference `run` (a synthetic runner that writes invented files and calls nothing) that shows all of them.

## Using Assay from another repository

Consumer repositories link `@assay/sdk` from an Assay checkout. Use its entry points from the adapter and its tests.

Install Assay's workspace dependencies, then register the SDK with Bun:

```sh
cd /path/to/assay
bun install
cd libs/sdk
bun link
```

In the consuming repository, the adapter's `package.json` declares it as a normal dependency:

```json
{
  "name": "my-project-assay-adapter",
  "private": true,
  "type": "module",
  "dependencies": {
    "@assay/sdk": "link:@assay/sdk"
  }
}
```

Then `bun install` at the repository root links it, and edits in the Assay checkout are seen at once, with no reinstall. The adapter and the repository's own commands import from these entry points:

| Entry point | Use |
| --- | --- |
| `@assay/sdk` | Adapter contract, record types and helpers, comparison policy types, and [Git helpers](../libs/git/README.md). |
| `@assay/sdk/sqlite` | [Read-only SQLite snapshots](../libs/sqlite-snapshot/README.md). Requires Bun. |
| `@assay/sdk/record` | [Record native evidence in-process](../libs/record/README.md). Requires Bun. |
| `@assay/sdk/results` | [Read and import research results](../libs/results/README.md). |
| `@assay/sdk/testing` | Conformance suite, synthetic fixtures, and the adapter run helper. Use in Bun tests. |

Invoke the CLI as `bun /path/to/assay/apps/cli/src/bin.ts`. See [the first session](README.md#a-first-session) for a shell alias.

CI and container builds need the same checkout, install, and registration steps before installing the adapter. The lockfile records the link name. Register it with `bun link` because `link:` takes a package name, `file:` cannot resolve Assay's `workspace:*` dependencies, and a version range would look in a registry. If Bun loses the registration, run `bun link` again in `libs/sdk`.
