import { known, missing } from "@assay/records";
import type { ResultsDeclaration } from "../src";

// The project's side of the two invented examples: what an adapter passes to the reader. An adapter
// keeps its own declaration beside its other source recognition and its comparison policy.

const count = (unit: string) => ({
  unit: known(unit),
  direction: "higher_is_better" as const,
  aggregation: "count" as const,
});

/** Per-case results: `per-case/`. */
export const readingStudy: ResultsDeclaration = {
  adapter: { name: "invented-reading", version: "1.0.0", system: "invented-reading" },
  protocols: {
    "reading-study": {
      suite: "reading-study",
      revisions: ["1"],
      cases: "allowed",
      criteria: ["exact", "cited"],
      // This producer's scenario digest hashes the question and the expected answer.
      scenarioDigestCovers: known(["input", "expectation"]),
      metrics: [
        { name: "casesExact", ...count("cases"), denominator: "casesInScope", criterion: "exact" },
        { name: "casesCited", ...count("cases"), denominator: "casesInScope", criterion: "cited" },
      ],
    },
  },
};

const ratio = {
  unit: known("ratio"),
  direction: "higher_is_better" as const,
  aggregation: "rate" as const,
};

/** Totals only: `aggregate-only/`. */
export const tastingTest: ResultsDeclaration = {
  adapter: { name: "invented-tasting", version: "1.0.0", system: "invented-tasting" },
  protocols: {
    "tasting-predictors": {
      suite: "tasting-predictors",
      revisions: ["1"],
      cases: "refused",
      criteria: [],
      scenarioDigestCovers: missing("no cases are imported"),
      metrics: [
        { name: "correct", ...count("items"), denominator: "itemsPredicted" },
        { name: "rankingAuc", ...ratio, denominator: "itemsRanked" },
        { name: "keptInTopK", ...count("items"), denominator: "itemsKept" },
        {
          name: "shuffledLabelAccuracy",
          ...ratio,
          direction: "not_directional",
          denominator: "itemsPredicted",
        },
      ],
    },
  },
};
