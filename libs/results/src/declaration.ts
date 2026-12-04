import type { DigestCoverage, MetricDeclaration } from "@assay/adapter-contract";
import { canonicalJson, known } from "@assay/records";
import type { Known } from "@assay/records";

// What a project says about the results it accepts. Everything that is the project's judgment is here
// and nowhere else in this library: who is importing, which protocols exist and which suite each
// becomes, what its metrics mean, which criteria it judges, and whether per-case results may be
// imported at all. Recognizing a source among a project's other sources, and its comparison policy,
// stay in the project's adapter.

export interface ResultsMetric extends MetricDeclaration {
  /**
   * The name of the metric that holds this one's denominator. When given, every statement of this
   * metric states a `denominator`, which is recorded as a count under this name; metrics of one
   * assessment that share a name must state the same number. Without it, none may be stated.
   */
  readonly denominator?: string;
  /**
   * Ties the metric to the per-case verdicts: its value is the number of cases that passed this
   * criterion (`aggregation: "count"`), or that number over the denominator (`"rate"`). Where the
   * manifest has per-case results, a value that disagrees with them is refused. Needs a `denominator`.
   */
  readonly criterion?: string;
}

export interface ResultsProtocol {
  /** The Assay suite the protocol's runs belong to. */
  readonly suite: string;
  /** The protocol revisions the project reads. Any other is refused. */
  readonly revisions: readonly string[];
  /**
   * `refused` for a protocol whose cases may not be imported (private data): a manifest that lists a
   * cases file is refused before that file or any other it names is opened.
   */
  readonly cases: "allowed" | "refused";
  /** The criteria a case verdict may name. */
  readonly criteria: readonly string[];
  readonly metrics: readonly ResultsMetric[];
  /**
   * What the producer's scenario digests cover. A run that states it must match the adapter's own
   * `capabilities.scenarioDigestCovers`.
   */
  readonly scenarioDigestCovers: Known<readonly DigestCoverage[]>;
}

export interface ResultsDeclaration {
  /** The importing adapter, as it names itself on its records. */
  readonly adapter: { readonly name: string; readonly version: string; readonly system: string };
  /** The protocols read, by the name a manifest states. */
  readonly protocols: { readonly [name: string]: ResultsProtocol };
}

const denominatorMeaning = (metricName: string): MetricDeclaration => ({
  name: metricName,
  unit: known("count"),
  direction: "not_directional",
  aggregation: "count",
});

const meaning = ({ name, unit, direction, aggregation }: ResultsMetric): MetricDeclaration => ({
  name,
  unit,
  direction,
  aggregation,
});

/** The record metrics a protocol can emit, by name. Throws for a declaration that contradicts itself. */
function protocolMetrics(protocol: ResultsProtocol): Map<string, MetricDeclaration> {
  const found = new Map<string, MetricDeclaration>();
  for (const metric of protocol.metrics) {
    if (found.has(metric.name)) throw new TypeError(`metric ${metric.name} is declared twice`);
    found.set(metric.name, meaning(metric));
    if (metric.criterion !== undefined) {
      if (!protocol.criteria.includes(metric.criterion)) {
        throw new TypeError(`metric ${metric.name} counts a criterion the protocol does not declare`);
      }
      if (metric.denominator === undefined || !["count", "rate"].includes(metric.aggregation)) {
        throw new TypeError(
          `metric ${metric.name} counts a criterion, so it is a count or a rate with a denominator`,
        );
      }
    }
  }
  const stated = new Set(found.keys());
  for (const metric of protocol.metrics) {
    if (metric.denominator === undefined) continue;
    if (stated.has(metric.denominator)) {
      throw new TypeError(`the denominator ${metric.denominator} has the name of a declared metric`);
    }
    found.set(metric.denominator, denominatorMeaning(metric.denominator));
  }
  return found;
}

/**
 * Every metric these protocols can put on a record, denominators included: what an adapter lists in
 * its `metrics`. Throws when one name would carry two meanings.
 */
export function resultsMetrics(declaration: ResultsDeclaration): MetricDeclaration[] {
  const all = new Map<string, MetricDeclaration>();
  for (const protocol of Object.values(declaration.protocols)) {
    for (const [metricName, declared] of protocolMetrics(protocol)) {
      const earlier = all.get(metricName);
      if (earlier !== undefined && canonicalJson(earlier) !== canonicalJson(declared)) {
        throw new TypeError(`metric ${metricName} is declared with two different meanings`);
      }
      all.set(metricName, declared);
    }
  }
  return [...all.values()];
}
