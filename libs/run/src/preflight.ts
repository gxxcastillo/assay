import { defineAdapter, offeredRunModes, runDispatchDecision } from "@assay/adapter-contract";
import type { Adapter, RunDeclaration, RunMode, RunRequest } from "@assay/adapter-contract";
import type { AccessDecision } from "@assay/store";
import {
  InvalidRunRequestError,
  RunDispatchRefusedError,
  RunModeNotOfferedError,
  RunNotOfferedError,
} from "./errors";
import { requestProblems } from "./request";
import type { DelegatedRunRequest } from "./types";

// Everything that can be decided before the runner is called, and before anything is written: the
// request's form, the adapter's declaration, and the dispatch gate. It is pure (the store's access
// decision is passed in), so a caller with no store yet can run it and refuse without creating one.

const NOT_SPENDING: RunDeclaration = { canSpend: false };

export interface Preflight {
  readonly declaration: RunDeclaration;
  readonly mode: RunMode;
  /** What the adapter will be asked, once the gate has allowed it. */
  readonly request: RunRequest;
  /** What Assay noticed about the request that the person should know. */
  readonly warnings: readonly string[];
}

/**
 * Judges a run request before anything is dispatched, in a fixed order, and returns what the adapter
 * will be asked:
 *
 * 1. The request's form (`InvalidRunRequestError`, every problem together): a blank suite, a mode that
 *    is not mock, replay, or live, a replay with nothing to replay from, a cap that is not a positive
 *    number, a timestamp that is not one.
 * 2. Access. A restricted project is refused by the gate with every other reason that applies
 *    (`RunDispatchRefusedError`), whatever the adapter offers.
 * 3. The adapter offers `run` (`RunNotOfferedError`) and the mode asked for (`RunModeNotOfferedError`):
 *    `mock` and `replay` follow the declared origins, `live` needs a `run` that declares it can spend.
 * 4. The dispatch gate (`RunDispatchRefusedError`, every reason together). Only a live request can
 *    spend, so a mock or replay request is judged as one that cannot; a live request needs explicit
 *    authorization, a positive cap the person supplied (passed on to the adapter), and the adapter's
 *    declared support for the project's spend control. No live request reaches the adapter without
 *    all three.
 */
export function preflightRun(
  project: string,
  adapter: Adapter,
  request: DelegatedRunRequest,
  access: AccessDecision,
): Preflight {
  defineAdapter(adapter);
  const problems = requestProblems(request);
  if (problems.length > 0) throw new InvalidRunRequestError(problems);
  const mode = request.mode as RunMode;
  const declared = adapter.capabilities.operations.run;
  const offers = declared !== undefined && typeof adapter.run === "function";
  const declaration = offers ? declared : NOT_SPENDING;
  const spend = request.spend;
  const optedIn = request.optedInDestinations ?? [];

  const permission = access.allowed
    ? ({ allowed: true } as const)
    : ({ allowed: false, reason: `the project is access-restricted: ${access.reason}` } as const);
  const refuseIfNotAllowed = (): void => {
    const decision = runDispatchDecision({
      declaration,
      mode,
      permission,
      spend,
      optedInDestinations: optedIn,
    });
    if (!decision.allowed) {
      throw new RunDispatchRefusedError(
        decision.refusals,
        access.allowed ? { protocol: [] } : { restriction: access, protocol: [] },
      );
    }
  };
  // A restricted project is refused before anything about the adapter, with every other reason too.
  if (!access.allowed) refuseIfNotAllowed();
  if (!offers) throw new RunNotOfferedError(adapter.name);
  const offered = offeredRunModes(adapter);
  if (!offered.includes(mode)) throw new RunModeNotOfferedError(adapter.name, mode, offered);
  refuseIfNotAllowed();

  const warnings: string[] = [];
  if (mode !== "live" && spend !== undefined && (spend.authorized || spend.capUsd !== undefined)) {
    warnings.push(
      `spend authorization and cap were not used: a ${mode} run cannot spend, so none was passed to the runner`,
    );
  }
  const adapterRequest: RunRequest = {
    project,
    suite: request.suite,
    mode,
    ...(mode === "live" && spend?.capUsd !== undefined ? { capUsd: spend.capUsd } : {}),
    ...(request.runId === undefined ? {} : { runId: request.runId }),
    ...(request.output === undefined ? {} : { output: request.output }),
    ...(mode === "replay" && request.replayFrom !== undefined ? { replayFrom: [...request.replayFrom] } : {}),
    options: request.options ?? {},
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  };
  return { declaration, mode, request: adapterRequest, warnings };
}
