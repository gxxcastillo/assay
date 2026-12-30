import { COVERAGE_STATES, COVERAGE_STATE_MEANINGS } from "@assay/compare";
import type {
  CaseEntry,
  CaseSide,
  ComparisonReport,
  CriterionChange,
  CriterionTally,
  EvidenceLink,
  Flag,
  FlagSeverity,
  MetricComparison,
  MetricValueState,
  SideReport,
} from "@assay/compare";
import { describeKey } from "@assay/inspect";
import { callsText, indent, inline, know, lines, number, outcomesText, plural, shortId } from "./format";

// Plain text for a comparison report. Nothing here decides anything: every status, flag, count, label,
// and reason is read from the report, and the words below only arrange them. The first thing printed is
// the comparability status and its flags, so a reader sees what limits the comparison before any number.

export interface CompareFormat {
  /** How many changed cases to list; `null` lists them all. */
  readonly cases: number | null;
}

/** The default number of changed cases listed in text; `--cases all` lists every one. */
export const DEFAULT_CASES = 20;

const SEVERITIES: readonly { severity: FlagSeverity; title: string; meaning: string }[] = [
  {
    severity: "incomparable",
    title: "INCOMPARABLE",
    meaning:
      "the sides were produced under different rules or contexts; do not read the counts as like for like",
  },
  {
    severity: "incomplete",
    title: "INCOMPLETE",
    meaning: "evidence the comparison depends on is absent, unfinished, or unsettled",
  },
  {
    severity: "note",
    title: "NOTES",
    meaning: "information a reader needs; not by itself a reason to distrust the comparison",
  },
];

/** Breaks text into lines of at most `width` columns, the first indented by `by` and the rest by `hang`. */
const wrap = (text: string, by: number, hang = by, width = 100): string[] => {
  const out: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line !== "" && (out.length === 0 ? by : hang) + line.length + 1 + word.length > width) {
      out.push(indent(line, out.length === 0 ? by : hang));
      line = word;
    } else line = line === "" ? word : `${line} ${word}`;
  }
  if (line !== "") out.push(indent(line, out.length === 0 ? by : hang));
  return out;
};

/** The first characters of a digest, with its algorithm prefix kept. */
const shortDigest = (digest: string): string => {
  const at = digest.indexOf(":");
  return at < 0 ? digest.slice(0, 12) : digest.slice(0, at + 13);
};

function flagLines(flags: readonly Flag[]): string[] {
  const out: string[] = [];
  for (const { severity, title, meaning } of SEVERITIES) {
    const group = flags.filter((f) => f.severity === severity);
    out.push(`${title} (${group.length}): ${meaning}`);
    if (group.length === 0) out.push(indent("none"));
    for (const flag of group) {
      out.push(indent(`- ${flag.code} [${flag.side}]`));
      out.push(...wrap(flag.message, 6));
    }
  }
  return out;
}

/** Only the states that hold a result; a state not listed holds none. */
const briefTally = (t: CriterionTally): string => {
  const parts = [
    ["passed", t.passed],
    ["not met", t.notMet],
    ["failed", t.failed],
    ["unevaluated", t.unevaluated],
    ["inapplicable", t.inapplicable],
    ["missing", t.missing],
  ].filter(([, n]) => (n as number) > 0);
  return parts.length === 0 ? "no results" : parts.map(([name, n]) => `${name} ${n}`).join(", ");
};

const tallyText = (t: CriterionTally): string =>
  `passed ${t.passed}, not met ${t.notMet}, failed ${t.failed}, unevaluated ${t.unevaluated}, inapplicable ${t.inapplicable}, missing ${t.missing}`;

function sideLines(name: "baseline" | "candidate", side: SideReport): string[] {
  const a = side.assessment;
  const run = side.run;
  const units = side.coverage.units;
  const review = side.coverage.review;
  const perCase = side.coverage.perCase;
  return [
    `${name.toUpperCase()}  assessment ${a.label} ${shortId(a.id)}${a.conflict ? `  CONFLICT: ${plural(a.versions, "stored version")}` : ""}`,
    indent(`identity     ${a.identity}`),
    indent(
      `run          ${run.key.runId} (${run.key.scheme}, suite ${run.suite})  ${run.id === null ? "run record not stored" : shortId(run.id)}${run.conflict ? `  CONFLICT: ${plural(run.versions, "stored version")}` : ""}`,
    ),
    indent(
      `arm          ${
        side.arm === null
          ? "none (an assessment of the whole run)"
          : `${side.arm.armId}${side.arm.label === null ? "" : ` "${side.arm.label}"`}; configuration ${know(side.arm.configuration, (c) => inline(c, 240))}`
      }`,
    ),
    indent(
      `evaluator    ${side.evaluator.id} revision ${side.evaluator.revision} (${side.evaluator.kind}); scorer attribution ${know(side.scorerAttribution, (c) => c)}`,
    ),
    indent(`expectations ${know(side.expectationVersion, (v) => v)}`),
    indent(
      `dataset      ${run.dataset === null ? "missing (run record not stored)" : know(run.dataset, (d) => (d.digest === undefined ? d.id : `${d.id} (${d.digest})`))}`,
    ),
    indent(
      `digests      scenario digests cover ${
        run.scenarioDigestCovers === null ? "missing" : know(run.scenarioDigestCovers, (c) => c.join(", "))
      }`,
    ),
    indent(`settings     ${inline(side.settings, 240)}`),
    indent(
      `execution    ${outcomesText(side.execution.outcomes)}; origin ${side.execution.callsRecorded ? side.execution.origin : "missing"}`,
    ),
    indent(`             ${callsText(side.execution.calls, side.execution.callsRecorded)}`),
    indent(
      perCase === "unavailable"
        ? "population   unavailable: the source keeps no per-case results (a stated limit of the evidence, not an error)"
        : `population   expected ${know(units.expected, String)}; observed ${units.observed.trials}; assessed ${units.assessed}; unassessed ${
            units.unassessed === null ? "unknown" : units.unassessed
          } (of expected); observed but not assessed ${units.observedUnassessed}; not observed ${
            units.notObserved === null ? "unknown" : units.notObserved
          }; reused ${units.reused}; unresolved ${units.unresolved}`,
    ),
    indent(
      `review       ${review.status}: pending review ${review.pendingReview}; members original ${review.original}, amended ${review.amended}, carried forward ${review.carriedForward}`,
    ),
    ...(perCase === "unavailable"
      ? []
      : [indent(`criteria     ${tallyText(side.coverage.criteria.total)} (over every member evaluation)`)]),
    indent(
      `metrics      computed ${side.coverage.metrics.computed}, uncomputable ${side.coverage.metrics.uncomputable}${
        side.coverage.metrics.uncomputableNames.length === 0
          ? ""
          : ` (${side.coverage.metrics.uncomputableNames.join(", ")})`
      }`,
    ),
    ...(run.warnings.length === 0
      ? [indent("warnings     none from the run")]
      : [indent(`warnings     ${run.warnings.map((w) => w.code).join(", ")} (from the run; see flags)`)]),
  ];
}

function alignmentLines(report: ComparisonReport): string[] {
  const a = report.alignment;
  if (a.state === "unavailable") {
    return ["ALIGNMENT: unavailable", ...wrap(a.reason, 2)];
  }
  const shared = a.cases.shared;
  const union = a.cases.union;
  const changedRow = "shared cases that differ in alignment, expectations, status, or a criterion tally";
  const row = (name: string, n: number, of: number): string =>
    indent(`${name.padEnd(changedRow.length)} ${n} of ${of}`, 4);
  return [
    "ALIGNMENT (cases are paired by case key and scenario digest)",
    ...wrap(a.repetitionRule, 2),
    indent(
      `case keys: baseline ${a.cases.baseline}, candidate ${a.cases.candidate}; ${union} distinct in all; ${shared} on both sides`,
    ),
    indent(`of ${union} distinct cases:`),
    row("matched (same key and digest)", a.matched, union),
    row("changed input (digest covers input only)", a.changedInput, union),
    row("changed scenario identity (input equivalence unknown)", a.changedIdentity, union),
    row("same id only (digest unknown; not the same input)", a.sameId, union),
    row("baseline only", a.unmatchedBaseline, union),
    row("candidate only", a.unmatchedCandidate, union),
    indent(`of ${shared} cases on both sides:`),
    row("assessed on both sides", a.pairs.bothAssessed, shared),
    row("failed or interrupted", a.pairs.failed, shared),
    row("not assessed", a.pairs.unassessed, shared),
    row(changedRow, a.changedCases, shared),
    ...(a.criteria.length === 0
      ? []
      : [
          indent(
            `passes by criterion on the ${shared} cases on both sides (cases not like for like in themselves, or with no single verdict on a side, are not counted; COMPARABILITY above still applies):`,
          ),
          ...a.criteria.map((x) =>
            indent(
              `${inline(x.criterion, 60)}: both ${x.passedBoth}, baseline only ${x.passedBaselineOnly}, candidate only ${x.passedCandidateOnly}, neither ${x.passedNeither}, not counted ${x.notCounted}`,
              4,
            ),
          ),
        ]),
  ];
}

function legendLines(): string[] {
  return [
    "COVERAGE STATES (counted separately; none stands in for another or for zero)",
    ...COVERAGE_STATES.flatMap((state) => wrap(`${state}: ${COVERAGE_STATE_MEANINGS[state]}`, 2, 6)),
  ];
}

const metricValue = (v: MetricValueState): string =>
  v.state === "computed"
    ? number(v.value)
    : v.state === "uncomputable"
      ? `uncomputable (${v.reason})`
      : "absent";

function metricLines(metrics: readonly MetricComparison[], policy: boolean): string[] {
  if (metrics.length === 0) return [indent("none recorded on either side")];
  return metrics.flatMap((m) => {
    const { baseline: bd, candidate: cd } = m.definition;
    const describe = (d: NonNullable<typeof bd>): string =>
      `unit ${know(d.unit, (u) => u)}; ${d.direction}; ${d.aggregation}`;
    // Both definitions when the sides declare them differently, so a reader sees what each side meant.
    const differ = bd !== null && cd !== null && describe(bd) !== describe(cd);
    const def = bd ?? cd;
    const unit = def === null ? "" : differ ? "" : ` [${describe(def)}]`;
    const head =
      m.state === "compared"
        ? `${m.name}${unit}: baseline ${metricValue(m.baseline)}, candidate ${metricValue(m.candidate)}, delta ${m.delta === null ? "none" : number(m.delta)}`
        : `${m.name}${unit}: baseline ${metricValue(m.baseline)}, candidate ${metricValue(m.candidate)}; no delta (withheld)`;
    return [
      indent(head),
      ...(differ && bd !== null && cd !== null
        ? [indent(`definition differs: baseline [${describe(bd)}]; candidate [${describe(cd)}]`, 6)]
        : []),
      ...(m.reason === null ? [] : wrap(`reason: ${m.reason}`, 6)),
      ...(policy
        ? [
            indent(
              m.label === null
                ? `no label${m.labelWithheld === null ? "" : `: ${m.labelWithheld}`}`
                : `label ${m.label}${m.direction === null ? "" : ` (direction ${m.direction})`}`,
              6,
            ),
          ]
        : []),
    ];
  });
}

function evidenceLine(link: EvidenceLink, callsRecorded: boolean): string {
  const evaluation =
    link.evaluation === null
      ? "not a member of the population (no evaluation)"
      : `${shortId(link.evaluation)} (${link.basis ?? "basis unknown"})`;
  return indent(
    `${describeKey(link.key)}: ${link.outcome}, ${callsRecorded ? link.origin : "origin missing"}${link.independent ? "" : `, REUSED (derived from ${link.derivedFrom === null ? "unknown" : shortId(link.derivedFrom)})`}; ${shortId(link.observation)}; ${evaluation}${
      link.judgedObservation !== null && link.judgedObservation !== link.observation
        ? `; judged another version ${shortId(link.judgedObservation)}`
        : ""
    }${link.conflict ? "; CONFLICT: more than one stored version" : ""}`,
    6,
  );
}

function caseSideLines(name: string, side: CaseSide | null, callsRecorded: boolean): string[] {
  if (side === null) return [indent(`${name}: no such case`, 4)];
  const digest =
    side.digest.state === "known"
      ? `digest ${shortDigest(side.digest.digest)}`
      : side.digest.state === "unknown"
        ? `digest unknown (${side.digest.reason})`
        : `digest inconsistent across repetitions (${side.digest.digests.map(shortDigest).join(", ")})`;
  const r = side.repetitions;
  return [
    indent(
      `${name}: ${side.status}; ${digest}; repetitions observed ${r.observed}, assessed ${r.assessed}, reused ${r.reused}, failed ${r.failed}`,
      4,
    ),
    ...side.evidence.map((link) => evidenceLine(link, callsRecorded)),
  ];
}

/** A criterion that never applied to the case, on either side: listed so a reader sees it, and no gap. */
function inapplicableLine(c: CriterionChange): string {
  return indent(
    `criterion ${c.criterion}: not applicable to this case on either side (baseline ${briefTally(c.baseline)}; candidate ${briefTally(c.candidate)}); no label by design, not a gap`,
    4,
  );
}

function criterionLines(c: CriterionChange, policy: boolean): string[] {
  return [
    indent(`criterion ${c.criterion} (differs; states not listed hold none)`, 4),
    indent(`baseline  ${briefTally(c.baseline)}`, 8),
    indent(`candidate ${briefTally(c.candidate)}`, 8),
    ...(policy
      ? [
          indent(
            c.label === null
              ? `no label${c.labelWithheld === null ? "" : `: ${c.labelWithheld}`}`
              : `label ${c.label}`,
            8,
          ),
        ]
      : []),
  ];
}

const equivalenceText = (c: CaseEntry): string =>
  c.inputEquivalence === "established"
    ? "same input established"
    : c.inputEquivalence === "changed"
      ? "input changed"
      : "input equivalence unknown";

function caseLines(c: CaseEntry, report: ComparisonReport): string[] {
  const policy = report.policy !== null;
  return [
    indent(
      `${c.caseKey}  ${c.alignment}; ${equivalenceText(c)}; expectations ${c.expectations}${c.pairCoverage === null ? "" : `; pair ${c.pairCoverage}`}`,
    ),
    ...caseSideLines("baseline", c.baseline, report.baseline.execution.callsRecorded),
    ...caseSideLines("candidate", c.candidate, report.candidate.execution.callsRecorded),
    ...c.criteria
      .filter((x) => x.changed && !x.inapplicableOnBothSides)
      .flatMap((x) => criterionLines(x, policy)),
    ...c.criteria.filter((x) => x.inapplicableOnBothSides).map(inapplicableLine),
    ...(policy
      ? [
          indent(
            c.label === null
              ? `no case label${c.labelWithheld === null ? "" : `: ${c.labelWithheld}`}`
              : `case label ${c.label}${c.labelBasis === null ? "" : ` (${c.labelBasis.labelled} criteria labelled, ${c.labelBasis.withheld} withheld${c.labelBasis.inapplicable === 0 ? "" : `, ${c.labelBasis.inapplicable} not applicable on both sides`})`}`,
            4,
          ),
        ]
      : []),
  ];
}

function casesLines(report: ComparisonReport, format: CompareFormat): string[] {
  if (report.alignment.state === "unavailable") {
    return ["CASES: none (per-case alignment is unavailable)"];
  }
  const changed = report.cases.filter((c) => c.changed);
  // Two populations, named apart: every distinct case (a case on one side only counts as differing), and
  // the cases on both sides, which the alignment table counts again.
  const shared = report.cases.filter((c) => c.baseline !== null && c.candidate !== null);
  const sharedChanged = shared.filter((c) => c.changed).length;
  const oneSided = changed.length - sharedChanged;
  // Cases whose identity or presence differs come first: they limit what the rest can claim. Cases that
  // differ only in expectations come last, so they do not push a changed result past the case limit.
  const matched = changed.filter((c) => c.alignment === "matched");
  const resultsDiffer = (c: CaseEntry): boolean =>
    c.baseline?.status !== c.candidate?.status || c.criteria.some((x) => x.changed);
  const ordered = [
    ...changed.filter((c) => c.alignment !== "matched"),
    ...matched.filter(resultsDiffer),
    ...matched.filter((c) => !resultsDiffer(c)),
  ];
  const shown = format.cases === null ? ordered : ordered.slice(0, format.cases);
  return [
    `CASES: ${changed.length} of ${report.cases.length} distinct cases differ (${oneSided} on one side only, ${sharedChanged} of ${shared.length} shared cases differ in alignment, expectations, status, or a criterion tally); ${report.cases.length - changed.length} unchanged and not listed`,
    ...(ordered.length === 0
      ? []
      : [
          ...wrap(
            "Listed first: cases whose scenario identity or presence differs; then cases whose results differ; then cases where only the expectations differ. Record ids are shortened to 12 digits; --json has them in full.",
            2,
          ),
        ]),
    ...shown.flatMap((c) => ["", ...caseLines(c, report)]),
    ...(shown.length < ordered.length
      ? [
          "",
          indent(
            `... ${ordered.length - shown.length} more changed ${ordered.length - shown.length === 1 ? "case" : "cases"} not listed: use --cases all to list every one, or --json for the whole report`,
          ),
        ]
      : []),
  ];
}

export function formatComparison(report: ComparisonReport, format: CompareFormat): string {
  const flags = report.comparability.flags;
  const counts = SEVERITIES.map(
    (s) => `${flags.filter((f) => f.severity === s.severity).length} ${s.severity}`,
  );
  const policy = report.policy;
  const labels = report.labels;
  return lines(
    `comparison  baseline ${shortId(report.baseline.assessment.id)}  ->  candidate ${shortId(report.candidate.assessment.id)}   (project ${report.project})`,
    "",
    `COMPARABILITY: ${report.comparability.status.toUpperCase()} (${counts.join(", ")})`,
    indent(
      "Flags are warnings, not errors: the report below states what it can. A scorer difference may reflect the scorer change and is not evidence the system improved.",
    ),
    flagLines(flags),
    "",
    policy === null
      ? "POLICY: none. No policy: no improvement or regression labels"
      : `POLICY: ${policy.id} version ${policy.version}${policy.settings === null ? "" : ` settings ${inline(policy.settings, 200)}`}`,
    indent(`labels: ${labels.state}`),
    ...labels.reasons.flatMap((r) => wrap(`- ${r}`, 4)),
    ...(labels.scorerDifference === null
      ? []
      : wrap(
          `policy ${labels.scorerDifference.accepted ? "accepted" : "did not accept"} the scorer difference (${labels.scorerDifference.differences.join(", ")}): ${labels.scorerDifference.reason}`,
          4,
        )),
    "",
    sideLines("baseline", report.baseline),
    "",
    sideLines("candidate", report.candidate),
    "",
    alignmentLines(report),
    "",
    legendLines(),
    "",
    "METRICS",
    metricLines(report.metrics, policy !== null),
    "",
    casesLines(report, format),
  );
}
