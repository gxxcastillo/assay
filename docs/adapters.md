# Adapters and the conformance suite

An adapter translates one project's saved files into Assay records. It lives in the consuming repository, next to the code that knows the project's formats, and is named by the project's [configuration](configuration.md). Assay ships no adapter for a real project.

## What an adapter is

The contract (its fields, the duties of `import`, capability declarations, and the contract version) is specified in [the adapter contract as built](../spec/interfaces.md#the-adapter-contract-as-built). In short: the adapter declares its name, version, the source versions it reads, what it can do and which origins its evidence carries, and the meaning of each metric; its operation `import` reads a source location and returns plain records; an adapter may also offer `assess` (below). It never touches the store, and an adapter that does not declare that it spends or transmits evidence never calls a paid or hosted service.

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
- and, only if it declares `assess`, passes seven more checks (see [Offering `assess`](#offering-assess)).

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

### Depending on the packages from another repository

Declare ordinary semver dependencies in the consuming repository's `package.json`: `@assay/adapter-contract` and `@assay/records` in `dependencies`, `@assay/testing` in `devDependencies`, each as `^0.1.0`. Nothing is published, so resolve them locally with `bun link`:

```sh
# once, in this repository (after `bun install`)
for lib in records store artifacts adapter-contract testing; do (cd libs/$lib && bun link); done

# in the consuming repository
bun link @assay/adapter-contract @assay/records @assay/testing
```