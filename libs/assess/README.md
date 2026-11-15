# @assay/assess

Reassesses saved evidence through a project's adapter and records the result as a NEW assessment beside the original. It reads and writes through the store's public interface, writes nothing to the project's files, and has no I/O of its own beyond verifying and reading the saved output artifacts.

```ts
import { rescore } from "@assay/assess";

const outcome = await rescore(store, adapter, {
  assessment: originalId, // the assessment whose population is reassessed; it stays as it is
  label: "corrected", // part of the new assessment's identity
  evaluator: { id: "gates", revision: "4" }, // which scorer to ask the adapter for
  assessedAt: "2031-01-01T00:00:00Z", // supplied by the caller; nothing here reads a clock
  settings: {}, // scorer settings, recorded on the assessment
  spend: { authorized: true, capUsd: 2 }, // only for an adapter that can spend
  optedInDestinations: [], // hosted destinations to treat as enabled for this call alone; the ones enabled in the store (`store.enableDestination`) always count
});
```

`recordAssessment(store, producer, { ...request, records })` records an assessment that was computed elsewhere. It dispatches nothing and cannot spend, but it passes the same permission check, the same verification, and the same checks on the records, and leaves the same attempt record.

## The order, and what each step refuses

1. The request must be well formed (`InvalidAssessmentRequestError`), judged first on every path, so a malformed request is reported as one even for an adapter that declares no `assess`. An adapter that declares no `assess` is not refused yet once the request is well formed: steps 2 to 4 run first, judged for a local operation that cannot spend, and only when they allow does the lack of `assess` refuse (`AssessNotOfferedError`). The evidence's protocol is the stronger fact: a locked evaluation is refused as locked, with its stated reasons, even through an import-only adapter that could not have rescored it anyway, and an unknown assessment is `BasisNotFoundError` whatever the adapter offers. `recordAssessment` has no adapter operation to lack, so it is unaffected. `requireRescorePermitted(store, { assessment })` runs just steps 2 to 4 for a caller that has no adapter to hand (the CLI uses it when the adapter module cannot be loaded).
2. **Access.** `store.checkAccess("assess")`. A restricted project is refused by the gate below, before the assessment is looked up; the evidence is not read.
3. **The saved assessment and its run** are read (`BasisNotFoundError`).
4. **The dispatch gate** (`evaluateDispatch`), fed with: permission (the restriction, and any protocol statement in the evidence), the adapter's declared destination and the project's opt-in for it (the destinations enabled in the store, plus any the caller names for this call), whether the adapter can spend, the caller's spend authorization, and the adapter's declared spend control. It throws `DispatchRefusedError` carrying every reason that applies, each with its check (`permission`, `destination_opt_in`, `spend_authorization`, `spend_control`). A local deterministic reassessment passes with permission alone. Nothing below runs when it refuses.
5. **The saved trials** are read; evidence that cannot be reassessed (run not stored, no per-case outputs, conflicting stored versions, or a member trial of the assessment whose observation is not among those loaded for its arm, which would leave the scorer a smaller population than the assessment judged) is refused with `EvidenceNotUsableError`, naming the trials by identity.
6. **Artifacts.** Every output of every trial in scope is verified against its recorded digest where its run was read from. A missing, changed, deleted (Assay's own copy, deleted by the user), or unverifiable output refuses with `ArtifactsNotVerifiedError`, naming each. A captured output is looked for in the store's copy area and only there. The adapter is handed accessors that re-check the digest over the bytes they return, so a file edited after verification is refused when read.
7. **Identity, as far as it can be known now.** When the request names the evaluator's revision, the new assessment's identity (run, arm, evaluator id and revision, label) is known before anything is dispatched. If a different rescore holds it (the stored attempt says what it was made from: basis, evaluator, settings, label, verified artifacts, and what it produced), or a version that no rescore or recording made does (an imported assessment, which names no attempt and so cannot be reproduced), `AssessmentIdentityTakenError` is thrown now, with `afterRun` false and no usage, because the adapter was not run. The same request again passes. Without a revision the adapter names it, so only the check at step 9 can tell.
8. **The adapter** scores the verified outputs and returns plain records. Assay hands it frozen copies of the saved records, so it cannot change them. An adapter's own refusal (`AssessRefusedError`) propagates.
9. **The result is checked** (`parseAssessOutput` in `@assay/adapter-contract`): one new assessment and its evaluations of the same suite, run, and arm; the requested label; an identity that is not the original's; its own evaluator (deterministic or ai, one identity throughout) with a known scorer commit and `settings.scorer` stating commit and dirty state; every evaluation judges exactly an observation version that was handed over; every handed trial is a member or listed in `settings.unassessed` as `[{ trial, reason }]`, with at least one member; usage present if and only if the adapter declares it can spend, and valid by the rules of the attempt record's `usage` (a non-negative whole number of calls, non-negative whole token counts when given, a cost that is billed with a finite non-negative amount, not billed, or unknown with a reason). Otherwise `InvalidAssessOutputError`.
10. **Identity.** An identity already held by a different result (the same label, a different outcome) refuses with `AssessmentIdentityTakenError`; a rescore never stores a second version of an existing assessment or evaluation. The same result again is already stored.
11. **One atomic import** of the attempt record, the evaluations, and the assessment (`AssessmentNotStoredError` if the store fails).

A refusal at any step stores nothing. An error from step 9 on happens after the adapter returned, and may follow spending: `InvalidAssessOutputError`, `AssessmentIdentityTakenError`, and `AssessmentNotStoredError` then carry `usage`, what the adapter reported it used, so a caller can say that usage was incurred though nothing was stored. A usage that fails the check above is reported as a problem and not carried as a fact. `AssessmentIdentityTakenError.afterRun` says whether the adapter had run (a scorer that cannot spend reports no usage but still ran).

## The protocol, read from the evidence

A project's protocol stays the project's. Assay reads only what the evidence states: `settings.protocol.generic_rescore` on the assessment (and on the run's `configuration.protocol`), and a run warning with code `locked_evaluation_protocol`. A protocol that is absent says nothing. A stated protocol must be an object whose `generic_rescore` is exactly `"permitted"` to let a rescore through: `"refused"` refuses with the stated `refusal_reason` (or the warning's message), and any other shape (a string such as `"locked"`, `null`, a list, an object without `generic_rescore`, another verdict) is treated as a refusal that names where it was found and what, without echoing a long value. These are read before any file is touched.

## What is recorded

The new assessment carries its own evaluator (id, revision, kind, scorer commit, and for a model-based one the model and prompt), expectation version, settings (including `settings.scorer`: the scorer's commit and whether its working tree was dirty), and members that judge exactly the saved observation versions. It never carries the original run's commit as its scorer.

The evaluations and the assessment link to an attempt record, a `source` record whose `attempt.operation` names the operation (`assess`, or `record`; the same field also carries a delegated run's attempt, see `@assay/run`), the assessment it started from, that the gate allowed it and on what grounds (destination, spend authorization and control), the ids of the output artifacts verified (their ids carry their content digests), and the usage a spending adapter reported (calls, tokens, cost). The record's identity follows the new assessment's and its digest covers what was done and what came out, so doing the same again changes nothing: the result is `unchanged` and `report.importId` is undefined. Only allowed dispatches leave an attempt record.

## Errors

All are typed and listed in `src/errors.ts`. `DispatchRefusedError` has `refusals`, `restricted`, `protocolRefused`, and `denial` (the restriction and each protocol statement with where it was stated).
