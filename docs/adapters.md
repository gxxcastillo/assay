# Adapters and the conformance suite

An adapter translates one project's saved files into Assay records. It lives in the consuming repository, next to the code that knows the project's formats, and is named by the project's [configuration](configuration.md). Assay ships no adapter for a real project.

## What an adapter is

The contract (its fields, the duties of `import`, capability declarations, and the contract version) is specified in [the adapter contract as built](../spec/interfaces.md#the-adapter-contract-as-built). In short: the adapter declares its name, version, the source versions it reads, what it can do and which origins its evidence carries, and the meaning of each metric; its operation `import` reads a source location and returns plain records; an adapter may also offer `assess` and `run` (below). It never touches the store, and an adapter that does not declare that it spends or transmits evidence never calls a paid or hosted service.

A module exports the adapter, or a factory for one:

```ts
import { CONTRACT_VERSION, defineAdapter } from "@assay/adapter-contract";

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

The `@assay/testing` package holds a small reference adapter (`referenceAdapter`) over an invented source format, with fixture builders; it shows the pieces an adapter has to get right.

Source ids that start with `research-results-addition:` and artifact names that start with `//research-results-addition:` are reserved for [additions to research results](../libs/results/README.md#names-in-the-records); no other kind of source may use them.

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
import { registerConformance } from "@assay/testing/conformance";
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

Declare it, and implement it, together (`defineAdapter` refuses one without the other):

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
- **Account for every trial you were handed.** `request.trials` is the whole population in scope. Each trial must be a member of the assessment (an evaluation of it) or be listed in the assessment's `settings.unassessed` as a plain JSON array of `{ trial, reason }`, where `trial` is the trial's `identity` and `reason` says why it was not scored (it did not complete, it saved no output, the original did not judge it). A trial in neither is refused, so is an unknown or repeated trial, a trial listed that is also a member, and an assessment with no member at all. Omit the key when every trial is scored. This is part of the `assess` operation (it is new and unreleased), so the contract version stays 1.
- **State your own scorer.** One evaluator for the assessment and every evaluation: deterministic (or ai, for an adapter that can spend), with `scorerCommit` known and `settings.scorer` giving `{ commit, dirty, changedPaths? }` for the scorer's own code, never the run's commit. Record the expectations you scored against (`expectations` on each evaluation, `expectationVersion` on the assessment) and your settings.
- **Report usage if you can spend.** `usage: { calls, inputTokens?, outputTokens?, cost }` (zero calls included), and record `model` and `prompt` on an ai evaluator. If `request.spend.capUsd` is present, honor it; an adapter that cannot declares `spendControl: "unsupported"` and Assay will not dispatch it. A deterministic adapter must not report usage.

Add `assess` to your conformance fixtures so the suite knows which scorer to ask for:

```ts
registerConformance(adapter, { valid, unsupportedVersion, alter, assess: { evaluator: { id: "gates", revision: "4" } } });
```

The seven checks: the records are accepted by the store; equal input gives equal records; the request is not mutated; altered bytes are refused (or never scored; the check alters a copy of your valid source of its own, so it never touches your fixtures); every handed trial is scored or listed as unassessed with a reason; the assessment is new, with its own evaluator identity; and usage is present exactly when `canSpend` is declared. `@assay/testing` has a reference `assess` (a deterministic rescore under corrected checks) and `syntheticJudgeAdapter` (a spending, model-style scorer that calls nothing, for proving gating and recording).

## Offering `run`

`run` delegates to the project's own runner. Offer it only if the project has a runner that Assay may start and that writes files your `import` already reads. The runner is used as it always is; `run` says where its files are and how the run ended. Assay does the rest: it checks the request, runs the dispatch gate, calls you, checks what you return, reads the files back through your own `import`, and stores them with an attempt record. You never see the store, and you return no records.

Declare it, and implement it, together (`defineAdapter` refuses one without the other):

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

The four checks: `run` is declared consistently (the method and the declaration agree; a runner that can spend says whether it honors spend control); a mock run completes, its output imports, a second import and an import of a copy are no-ops, and no call of a mock run has another origin; a live request is refused by the gate before the runner is called unless it is authorized, capped, and supported (the suite never makes a live request of your adapter, so it spends nothing); and a replay with nothing to replay from is refused by your runner. Not checked: the cap and abort behavior of a live run, a replay's links to its originals, and unfinished runs. `@assay/testing` has a reference `run` (a synthetic runner that writes invented files and calls nothing) that shows all of them.

## Using Assay from another repository

A consuming repository depends on one Assay package, `@assay/sdk`, and imports nothing else from Assay. The repositories are developed on one machine, so the package is linked from the Assay checkout rather than installed from a registry. Nothing is published.

One-time setup, in the Assay checkout (this registers the package in your own Bun state, under `~/.bun`):

```sh
cd <Assay checkout>/libs/sdk && bun link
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

- `@assay/sdk`: the adapter contract (`defineAdapter`, `CONTRACT_VERSION`, the request and output types), the records, the types of the comparison policy an adapter may supply (`ComparisonPolicy` and the types it uses), and the Git helpers: `repositoryRoot(directory)`, `readFileState(repository, files)` (the checked-out commit, whether any of the files differs from it, the changed paths and a SHA-256 of each file now), `openGitObjects(repository)` (lookups of a commit, a file's blob id and a file's SHA-256 at a commit, each remembering only the answers Git gave), and `GitStateError`. The caller names the work-tree root and the files; nothing is found from the working directory, and Git is run with argument arrays and `--literal-pathspecs`, so a file name is only a name. It does not import `bun:test` or `bun:sqlite`. See [the library's README](../libs/git/README.md).
- `@assay/sdk/sqlite`: `openSnapshot(path)`, a private, read-only, in-memory copy of a live SQLite database (including what only its `-wal` file holds) made without opening the source with SQLite or writing anything beside it, and `SnapshotError`, the base class of its three refusals (`SnapshotFormatError`, `SnapshotBusyError`, `SnapshotReadError`). It imports `bun:sqlite`, which is why it is not part of the main entry point; import it only where Bun runs the code. See [the library's README](../libs/sqlite-snapshot/README.md).
- `@assay/sdk/record`: `recordEvidence(adapter, location, options)`, which does in-process what `assay import` does, for a project's own eval command that has just written its native evidence: it reads the location through the adapter you pass and imports what the adapter yields into the project's store as one atomic write, exactly as `assay import` does (the store's own batch validation is the only judgment), and returns the counts by kind (stored, unchanged, conflicts) that `assay import` prints. The project id comes from the `project` option or from `assay.config.json` (the `config` option, then `ASSAY_CONFIG`, then the nearest one above `cwd`; only the project id is taken from it and the adapter module it names is never loaded); the store is the `store` option, then `ASSAY_STORE`, then the project's default location. `recordingRequested(flag, env)` is the opt-in rule: true when `flag` is true or `ASSAY_STORE` is set and not blank, so nothing is recorded, and no store is created, for a command that was not asked to. Conflicts are reported, not thrown; the store's and the adapter's own errors are thrown as they are, and `describeRecordingFailure(error)` turns one into a single line for a warning that says the evidence on disk is safe and that importing it again is safe. It imports `bun:sqlite`, which is why it is not part of the main entry point. See [the library's README](../libs/record/README.md).
- `@assay/sdk/results`: the research-results format, for an adapter whose project's research scripts write it. The adapter declares what it accepts (protocols, suites, metrics, criteria, whether per-case results are allowed) and calls `findResults` and `importResults`; the reader is strict, verifies every listed file, and refuses with field paths and codes only. It does not import `bun:test` or `bun:sqlite`. See [the library's README](../libs/results/README.md) for the format and an example.
- `@assay/sdk/testing`: `registerConformance`, `useWorkspace`, the reference adapter and fixtures, and `run`, which drives an adapter through Assay's dispatch gate as the CLI does. It imports `bun:test`, so only test files import it.

The CLI is run from the Assay checkout (`bun <Assay checkout>/apps/cli/src/bin.ts`) or after `bun link` in `apps/cli`; it is not a dependency of the adapter. The CLI and the adapter load the same Assay files, so they share one copy of each package.

Limits. `link:@assay/sdk` names a package registered on this machine, so a fresh clone, hosted CI, or a container build cannot install the adapter until `bun link` has been run there, and a `bun.lock` that records the link does not say where the Assay checkout is. Bun's `link:` does not take a path, and `file:` does not work because Assay's packages depend on each other through `workspace:*`. Reinstalling Bun or clearing `~/.bun` drops the registration; run `bun link` again in `libs/sdk`. A version range in the manifest cannot replace the link: nothing is published, so a range would be looked up in a registry and fail.
