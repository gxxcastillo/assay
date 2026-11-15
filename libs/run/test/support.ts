import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { Adapter, RunOutput, RunRequest } from "@assay/adapter-contract";
import { referenceAdapter } from "@assay/testing";

export const WHEN = "2031-01-01T00:00:00Z";

/** The runner behind an adapter, with every request it was asked recorded. */
export function recording(adapter: Adapter = referenceAdapter): { adapter: Adapter; requests: RunRequest[] } {
  const requests: RunRequest[] = [];
  const run = adapter.run;
  if (run === undefined) throw new Error("the adapter has no run");
  return {
    requests,
    adapter: {
      ...adapter,
      run: (request) => {
        requests.push(request);
        return run.call(adapter, request);
      },
    },
  };
}

/** The adapter with its runner replaced: what the project's runner does is the test's to say. */
export const withRunner = (
  adapter: Adapter,
  runner: (request: RunRequest) => Promise<RunOutput> | RunOutput,
): Adapter => ({ ...adapter, run: async (request) => runner(request) });

/** The adapter with different declarations: what `run` can do, when it captures, which origins its evidence carries. */
export function declaring(
  adapter: Adapter,
  change: {
    run?: {
      canSpend: boolean;
      spendControl?: "supported" | "unsupported";
      destination?: { kind: "hosted"; name: string };
    };
    capture?: "incremental" | "end_of_run";
    origins?: ("live" | "mock" | "replay")[];
  },
): Adapter {
  return {
    ...adapter,
    capabilities: {
      ...adapter.capabilities,
      ...(change.capture === undefined ? {} : { capture: change.capture }),
      ...(change.origins === undefined ? {} : { origins: change.origins }),
      operations: {
        ...adapter.capabilities.operations,
        ...(change.run === undefined ? {} : { run: change.run }),
      },
    },
  } as Adapter;
}

/** The reference runner's output without the usage a runner that cannot spend does not report. */
export const withoutUsage = (adapter: Adapter): Adapter =>
  withRunner(adapter, async (request) => {
    const { usage: _usage, ...rest } = await (adapter.run as NonNullable<Adapter["run"]>)(request);
    return rest;
  });

/** Every file under a directory with its digest, for proving nothing was written. */
export function fingerprintTree(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else files[relative(root, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(root);
  return files;
}
