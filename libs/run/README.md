# @assay/run

Delegates a run to a project's own runner through its adapter, then takes what the runner wrote into the same history as an imported run. The runner is used as it always is: it writes its native files, and Assay reads them back through the adapter's own `import`. A delegated run and a direct import of the same files are therefore one piece of evidence, and importing the files later changes nothing. The library reads and writes through the store's public interface, reads no clock, and has no I/O of its own.

```ts
import { run } from "@assay/run";

const result = await run(store, adapter, {
  suite: "answers", // the suite or task, by the name the project's runner knows it by
  mode: "live", // "mock", "replay", or "live"; anything else is a malformed request
  ranAt: "2031-01-01T00:00:00Z", // supplied by the caller; nothing here reads a clock
  spend: { authorized: true, capUsd: 2 }, // a live run needs both
  output: "/path/to/runs", // where the runner writes (optional; the adapter has a default or refuses)
  runId: "answers-live-1", // optional, when the runner lets it be chosen
  replayFrom: [], // a replay: earlier run locations to take results from
  options: {}, // adapter-specific plain data, not interpreted
  signal, // optional AbortSignal; the runner stops, keeps what it captured, reports "interrupted". Aborted before the runner is called (while a replay's earlier runs are imported): the runner is not called, the result is interrupted and says nothing was run
});
```

`preflightRun(project, adapter, request, access)` is the pure first half (request form, access, the adapter's declaration, the dispatch gate). `run` takes a store, or a `RunStoreSource` (`{ project, existing, open() }`) for a caller that wants none created unless something is to be stored: `open` is called, once, only when a replay imports its earlier runs or the runner left records. A refusal, an adapter that will not run, a crash, or a run that preserved nothing never opens one. The caller closes whatever it opened.

## The order, and what each step refuses

1. **The request's form** (`InvalidRunRequestError`, every problem together): a blank suite, a mode that is not `mock`, `replay`, or `live` (an unknown mode is a malformed request, not a refusal), a replay with nothing to replay from, `replayFrom` on another mode, a cap that is not a finite number above zero, options that are not plain JSON, a time that is not a time.
2. **Access and the dispatch gate** (`RunDispatchRefusedError`, with every reason that applies together): a restricted project (whatever the adapter offers), a hosted destination the project has not enabled, and, for a **live** run only, spend that is not authorized, a cap that was not supplied, and an adapter whose `spendControl` is not `supported`. A mock or replay run is judged as one that cannot spend. No live request reaches the adapter without all three.
3. **The adapter offers `run`** (`RunNotOfferedError`) **and the mode** (`RunModeNotOfferedError`): `mock` and `replay` follow the adapter's declared origins; `live` exists only when `run` declares `canSpend` and the evidence can carry the live origin.
4. **A replay's sources** are read through the adapter's `import` and judged by the same rules as the runner's own files in step 7 (every record valid, exactly one source record, no operation already stated), all of them before any is written; then each is imported (a no-op when already stored), so the replayed trials' `derivedFrom` links resolve. A source that cannot be read or is not acceptable (`ReplaySourceError`) leaves the store as it was. A source the store reports a conflict for (`ReplaySourceError` with `conflicts`) also refuses the run before the runner is called, but the store has by then kept the conflicting version beside the first, as an import does, so the sources imported up to it stay.
5. **The runner** is called with the request (a live one with its cap, a replay with `replayFrom`). The adapter's own `RunRefusedError` propagates unchanged, except for a replay, where it is a `ReplayRefusedError` (the adapter's own as `cause`) that carries what the replay had imported; any other throw is `RunnerFailedError`, whose spend is unknown for a live run.
6. **The result is checked** (`parseRunOutput` in `@assay/adapter-contract`, `InvalidRunOutputError`): a known outcome, a reason for an unfinished run, a location for a completed one, valid usage present if and only if the adapter can spend, and a mock or replay run that bills nothing.
7. **The files are imported** through the adapter's `import`, one location at a time. Each must yield exactly one source record and no operation of its own, and a mock request may carry only mock calls and a replay only replay calls (`RunEvidenceNotImportedError`).
8. **One atomic import** (`RunNotStoredError` if the store fails): each source record carries the attempt in `attempt.operation`. `attempt` is outside the content digest, so the record's id is the one a plain import of the same files yields.

A refusal at steps 1 to 3 runs nothing and stores nothing. A replay then imports its earlier runs (step 4) before the runner is called, so **they stay stored whatever happens afterwards**: every later error (the adapter's refusal of a replay, `RunnerFailedError`, `InvalidRunOutputError`, `RunEvidenceNotImportedError`, `RunNotStoredError`, and a conflicting source's `ReplaySourceError`) carries `replayImported`, each earlier run with the store's report, and `replayRecordsAdded` counts the records that were new. The runner's own records are stored only by the final import (step 8), so an error before it stores none of them. An error from step 5 on happens after the runner was called, so it also says what is known about money: `usage` when the adapter reported a valid one, otherwise `spendUnknown` for a live run. An unknown cost is never zero.

## Unfinished runs

The outcome is the runner's own word: `completed`, `interrupted`, or `failed`. With `capture: "incremental"` Assay imports what the runner reports it captured, and the stored run says it did not complete. With `capture: "end_of_run"` an unfinished run persisted nothing, so nothing is imported and `preservation.statement` says so. The result separates what completed, the known errors (each trial's recorded error), and what is unknown (calls dispatched whose outcome was never recorded, calls with unknown cost), all counted from the stored records, never from what the runner claimed.

## What is recorded

`RunAttempt` (in `@assay/records`): the mode, how the runner ended, that the gate allowed it and on what grounds (destination, and for a live run the cap), the earlier locations a replay drew from, and the usage the adapter reported. `assay show` prints it, and prints the lineage of a replay (each trial linked to its original: no new repetition, no new spend).

## What the records cannot express

- An attempt that preserved nothing (an unfinished run with end-of-run capture) leaves no record: the store has no record kind for it, and the attempt record rides on a source record that does not exist. The result reports it; the store does not.
- A call has no field for the cap it ran under; the cap is on the attempt.
- `usage.cost` is a single value. A run with an unknown cost has no machine-readable floor of what was billed; any known part is in the reason text.
- A run cannot state that it failed as opposed to being interrupted unless the source format does; the runner's word is on the attempt only.
- A cap overrun is reported as a note, not refused: Assay cannot stop a runner that spent past its cap.
