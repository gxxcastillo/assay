import { syntheticJudgeAdapter } from "@assay/testing";
import type { SyntheticJudgeOptions } from "@assay/testing";

// An adapter module whose assess is the synthetic model-based judge: it can spend (invented usage, no
// model, no network). The configuration's options choose its spend control and destination.
export function createAdapter(
  options: Pick<SyntheticJudgeOptions, "spendControl" | "destination" | "fault">,
) {
  return syntheticJudgeAdapter(options);
}
