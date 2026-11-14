import { rmSync } from "node:fs";
import { join } from "node:path";
import { RunRefusedError } from "@assay/adapter-contract";
import type { Adapter, RunOutput, RunRequest } from "@assay/adapter-contract";
import { referenceAdapter } from "@assay/testing";

// The reference adapter, with its `run` declared or behaving as the configuration's options say, the
// way a project's adapter might: a runner that cannot hold the project's spend cap, one that captures
// evidence only at the end of a run, one that cannot spend at all, one that crashes, one that leaves
// files its own import cannot read, one that refuses. The runner is the reference adapter's synthetic
// one: it writes invented files and calls nothing.

export type RunVariant =
  | "unsupported-control"
  | "end-of-run"
  | "mock-only"
  | "throws"
  | "bad-files"
  | "refuses"
  | "no-usage"
  | "hangs"
  | "interrupts-import";

/**
 * The runner of the `hangs` variant: it announces that it started, then waits until the test lets it
 * go, ignoring the abort signal the way a runner stuck in a long call would. `started` resolves when it
 * is running; `release()` lets it carry on and finish as the reference runner does with the signal it
 * was given.
 */
export const hangingRunner = {
  started: Promise.resolve(),
  release: (): void => {},
  /** Called by the runner itself. */
  wait: async (): Promise<void> => {},
  /** Arms it again for the next test. */
  reset(): void {
    let announce: () => void = () => {};
    let proceed: () => void = () => {};
    this.started = new Promise<void>((resolve) => {
      announce = resolve;
    });
    const released = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    this.release = proceed;
    this.wait = async () => {
      announce();
      await released;
    };
  },
};

/**
 * The `interrupts-import` variant: `onImport` runs when the adapter's `import` is called (a test fires
 * the interrupt there, the way a person's ^C arrives while a replay's earlier runs are being read), and
 * `runs` counts the times its runner was called.
 */
export const importHook = {
  onImport: (): void => {},
  runs: 0,
  reset(): void {
    this.onImport = () => {};
    this.runs = 0;
  },
};

const reference = referenceAdapter.run as NonNullable<Adapter["run"]>;

export function createAdapter(options: { readonly variant: RunVariant }): Adapter {
  const { variant } = options;
  const { capabilities } = referenceAdapter;
  const declare = (
    run: { canSpend: boolean; spendControl?: "supported" | "unsupported" },
    more: Record<string, unknown> = {},
  ): Adapter =>
    ({
      ...referenceAdapter,
      capabilities: {
        ...capabilities,
        ...more,
        operations: { ...capabilities.operations, run },
      },
    }) as Adapter;

  switch (variant) {
    case "unsupported-control":
      return declare({ canSpend: true, spendControl: "unsupported" });
    case "end-of-run":
      return declare({ canSpend: true, spendControl: "supported" }, { capture: "end_of_run" });
    case "mock-only":
      return {
        ...declare({ canSpend: false }, { origins: ["mock", "replay"] }),
        run: async (request: RunRequest): Promise<RunOutput> => {
          const { usage: _usage, ...rest } = await reference(request);
          return rest;
        },
      };
    case "throws":
      return {
        ...declare({ canSpend: true, spendControl: "supported" }),
        run: async () => {
          throw new Error("the runner crashed");
        },
      };
    case "refuses":
      return {
        ...declare({ canSpend: true, spendControl: "supported" }),
        run: async () => {
          throw new RunRefusedError("this suite is frozen for the release");
        },
      };
    case "no-usage":
      return {
        ...declare({ canSpend: true, spendControl: "supported" }),
        run: async (request: RunRequest): Promise<RunOutput> => {
          const { usage: _usage, ...rest } = await reference(request);
          return rest;
        },
      };
    case "hangs":
      return {
        ...declare({ canSpend: true, spendControl: "supported" }),
        run: async (request: RunRequest): Promise<RunOutput> => {
          await hangingRunner.wait();
          return reference(request);
        },
      };
    case "interrupts-import":
      return {
        ...declare({ canSpend: true, spendControl: "supported" }),
        import: async (request) => {
          importHook.onImport();
          return referenceAdapter.import(request);
        },
        run: async (request: RunRequest): Promise<RunOutput> => {
          importHook.runs += 1;
          return reference(request);
        },
      };
    case "bad-files":
      return {
        ...declare({ canSpend: true, spendControl: "supported" }),
        run: async (request: RunRequest): Promise<RunOutput> => {
          const result = await reference(request);
          for (const location of result.locations) rmSync(join(location, "trials.jsonl"));
          return result;
        },
      };
  }
}
