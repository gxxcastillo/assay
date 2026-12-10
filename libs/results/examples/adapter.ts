// An adapter for the two invented examples, so a configuration can name it and `assay import` reads one.
import { CONTRACT_VERSION, defineAdapter } from "@assay/adapter-contract";
import { readingStudy, tastingTest } from "./declarations";
import { RESULTS_FORMAT_VERSION, importResults, resultsMetrics } from "../src/index";

export default function resultsAdapter({ example }: { example: "per-case" | "aggregate-only" }) {
  const declaration = example === "per-case" ? readingStudy : tastingTest;
  const protocol = Object.values(declaration.protocols)[0];
  if (protocol === undefined) throw new Error("the declaration has no protocol");
  return defineAdapter({
    name: declaration.adapter.name,
    version: declaration.adapter.version,
    contractVersion: CONTRACT_VERSION,
    system: declaration.adapter.system,
    sourceVersions: [RESULTS_FORMAT_VERSION],
    capabilities: {
      operations: { import: { canSpend: false } },
      origins: ["live"],
      capture: "end_of_run",
      scenarioDigestCovers: protocol.scenarioDigestCovers,
    },
    metrics: resultsMetrics(declaration),
    import: (request) => importResults(request, declaration),
  });
}
