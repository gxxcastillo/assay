import { existsSync, readFileSync, statSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import type { ComparisonReport } from "@assay/compare";
import type { ProjectListing } from "@assay/inspect";
import { known } from "@assay/records";
import type { Metric, RecordId } from "@assay/records";
import { openStore } from "@assay/store";
import {
  alterSource,
  copySource,
  directPopulation,
  scorerCorrectionRuns,
  summaryComparisonRow,
} from "@assay/testing";
import type { BuiltRun, DirectCase, SummaryRow } from "@assay/testing";
import { useCli } from "./support/harness";
import type { TestProject } from "./support/harness";

// What a person sees from `assay compare`, driven through the CLI against a real store in a temp
// directory. Sources are synthetic, written to disk and imported through the reference adapter; the
// aggregate-only rows are records an adapter for such a source would emit, stored directly.

const cli = useCli();

const assessments = async (project: TestProject): Promise<ProjectListing["assessments"]> => {
  const listing = await project.cli(["list", "--json"]);
  return listing.json<ProjectListing>().assessments;
};

async function correction(project: TestProject) {
  const { before, after } = scorerCorrectionRuns(project.runs);
  for (const built of [before, after]) {
    const imported = await project.cli(["import", built.location]);
    expect(imported.code).toBe(0);
  }
  const all = await assessments(project);
  const pick = (built: BuiltRun, label: string, arm = "A0-current") => {
    const found = all.find((a) => a.run.runId === built.runId && a.armId === arm && a.label === label);
    if (found === undefined) throw new Error(`no ${label} assessment of ${arm} in ${built.runId}`);
    return found.id;
  };
  return {
    before,
    after,
    beforeOriginal: pick(before, "original"),
    afterOriginal: pick(after, "original"),
    afterReviewed: pick(after, "reviewed-1"),
    beforeOther: pick(before, "original", "A1-terse"),
  };
}

const compareArgs = (baseline: string, candidate: string, ...rest: string[]) => [
  "compare",
  "--baseline",
  baseline,
  "--candidate",
  candidate,
  ...rest,
];

/** Positions of the given markers in the text, which must all be present. */
function positions(text: string, ...markers: string[]): number[] {
  return markers.map((m) => {
    const at = text.indexOf(m);
    expect(at, `"${m}" is in the output`).toBeGreaterThanOrEqual(0);
    return at;
  });
}

const importRows = (project: TestProject, ...rows: Pick<SummaryRow, "records">[]): void => {
  const store = openStore({ project: "demo", path: project.storePath });
  try {
    for (const row of rows) store.importRecords(row.records);
  } finally {
    store.close();
  }
};

describe("a flagged comparison of a scorer correction", () => {
  test("leads with the status and the flags, then the policy line, both sides, the alignment, the legend, and the cases", async () => {
    const project = cli.create();
    const c = await correction(project);
    const result = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const text = result.stdout;

    const order = positions(
      text,
      "COMPARABILITY: INCOMPARABLE",
      "INCOMPARABLE (2)",
      "INCOMPLETE (2)",
      "POLICY: none. No policy: no improvement or regression labels",
      "BASELINE  assessment original",
      "CANDIDATE  assessment reviewed-1",
      "ALIGNMENT",
      "COVERAGE STATES",
      "METRICS",
      "CASES:",
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The status is the first thing after the title line.
    expect(text.split("\n").slice(2, 3)[0]).toStartWith("COMPARABILITY: INCOMPARABLE");
  });

  test("states the differing scorer attribution, the review coverage, and the pending review without calling any of it an improvement", async () => {
    const project = cli.create();
    const c = await correction(project);
    const { stdout: text } = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed));

    expect(text).toContain("scorer attribution 6fddcb9");
    expect(text).toContain("scorer attribution 127e772");
    expect(text).toContain("- scorer_differs [both]");
    expect(text).toContain("are not evidence");
    expect(text).toContain("- review_coverage_differs [both]");
    expect(text).toContain("- pending_review [baseline]");
    expect(text).toContain("50 of 50 assessed units are pending review");
    expect(text).toContain("review       pending: pending review 50; members original 50, amended 0");
    expect(text).toContain("review       complete: pending review 0; members original 0, amended 50");
    expect(text).toContain("evaluator    gates revision 3 (deterministic)");
    // Without a policy nothing is labelled.
    expect(text).not.toMatch(/\blabel (improved|regressed|unchanged|mixed)\b/);
    expect(text).not.toContain("case label");
  });

  test("counts the alignment with denominators, and lists the changed scenario identities first with their evidence", async () => {
    const project = cli.create();
    const c = await correction(project);
    const { stdout: text } = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed));

    expect(text).toMatch(/matched \(same key and digest\)\s+20 of 25/);
    expect(text).toMatch(/changed input \(digest covers input only\)\s+5 of 25/);
    expect(text).toMatch(/assessed on both sides\s+25 of 25/);
    expect(text).toContain("case keys: baseline 25, candidate 25; 25 distinct in all; 25 on both sides");
    // Changed cases first, each with both sides' evidence links.
    const cases = text.slice(text.indexOf("CASES:"));
    const firstCase = cases.slice(cases.indexOf("  sc-03"));
    expect(firstCase).toMatch(/^ {2}sc-03 {2}changed_input/);
    expect(firstCase).toMatch(
      /A0-current \/ sc-03 \/ 0: completed, live; observation:sha256:[0-9a-f]{12}; evaluation:sha256:[0-9a-f]{12} \(original\)/,
    );
    expect(firstCase).toMatch(/\(amended\)/);
    // A legend of every coverage state.
    for (const state of [
      "judged",
      "missing",
      "inapplicable",
      "failed",
      "unevaluated",
      "pending_review",
      "uncomputable",
      "unavailable",
    ]) {
      expect(text).toContain(`  ${state}: `);
    }
    expect(text).toMatch(
      /gates_passed \[unit count; higher_is_better; sum\]: baseline 175, candidate 173, delta -2/,
    );
  });

  test("caps the changed cases and says how to see the rest", async () => {
    const project = cli.create();
    const c = await correction(project);
    const capped = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--cases", "3"));
    expect(capped.code).toBe(0);
    expect(capped.stdout.match(/^ {2}sc-\d+ {2}/gm)).toHaveLength(3);
    expect(capped.stdout).toContain("... 22 more changed cases not listed: use --cases all");

    const all = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--cases", "all"));
    expect(all.stdout.match(/^ {2}sc-\d+ {2}/gm)).toHaveLength(25);
    expect(all.stdout).not.toContain("more changed");

    const bad = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--cases", "many"));
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('--cases takes a number or "all"');
  });

  test("accepts a unique prefix of an assessment id, as show does", async () => {
    const project = cli.create();
    const c = await correction(project);
    const full = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--json"));
    const prefixed = await project.cli(
      compareArgs(c.beforeOriginal.slice(0, 30), c.afterReviewed.slice(0, 30), "--json"),
    );
    expect(prefixed.code).toBe(0);
    expect(prefixed.stdout).toBe(full.stdout);
  });

  test("compares an assessment with itself as clear, with a note, and no changed case", async () => {
    const project = cli.create();
    const c = await correction(project);
    const result = await project.cli(compareArgs(c.afterReviewed, c.afterReviewed));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("COMPARABILITY: CLEAR (0 incomparable, 0 incomplete, 1 note)");
    expect(result.stdout).toContain("- same_assessment [both]");
    expect(result.stdout).toContain(
      "CASES: 0 of 25 distinct cases differ (0 on one side only, 0 of 25 shared cases differ",
    );
  });
});

describe("a clear comparison", () => {
  test("of two populations that agree prints a clear status, no flags, and the case counts", async () => {
    const project = cli.create();
    const cases: DirectCase[] = ["a", "b", "c"].map((id) => ({
      id,
      trials: [{ results: { "gate-1": "passed", "gate-2": "failed" } }],
    }));
    const base = directPopulation({ runId: "direct-base", cases });
    const cand = directPopulation({ runId: "direct-cand", cases });
    const store = openStore({ project: "demo", path: project.storePath });
    store.importRecords(base.records);
    store.importRecords(cand.records);
    store.close();

    const result = await project.cli(compareArgs(base.assessment, cand.assessment));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const text = result.stdout;
    expect(text).toMatch(/COMPARABILITY: CLEAR \(0 incomparable, 0 incomplete, \d+ note/);
    expect(text).toContain("INCOMPARABLE (0)");
    expect(text).toContain("INCOMPLETE (0)");
    expect(text).toMatch(/matched \(same key and digest\)\s+3 of 3/);
    expect(text).toContain(
      "CASES: 0 of 3 distinct cases differ (0 on one side only, 0 of 3 shared cases differ in alignment, expectations, status, or a criterion tally); 3 unchanged and not listed",
    );
    expect(text).toContain("POLICY: none.");
  });
});

describe("a criterion that does not apply to a case on either side", () => {
  test("is listed with its tallies as not applicable, and the --json entry says so", async () => {
    const project = cli.create();
    const trial = (g: "passed" | "failed") => ({ results: { g, u: "inapplicable" as const } });
    const base = directPopulation({ runId: "base", cases: [{ id: "a", trials: [trial("passed")] }] });
    const cand = directPopulation({ runId: "cand", cases: [{ id: "a", trials: [trial("failed")] }] });
    const store = openStore({ project: "demo", path: project.storePath });
    store.importRecords(base.records);
    store.importRecords(cand.records);
    store.close();

    const text = (await project.cli(compareArgs(base.assessment, cand.assessment))).stdout;
    expect(text).toContain("criterion g (differs;");
    expect(text).toMatch(
      /criterion u: not applicable to this case on either side \(baseline .*inapplicable 1.*; candidate .*inapplicable 1.*\); no label by design, not a gap/,
    );
    expect(text).not.toContain("criterion u (differs;");

    const report = (
      await project.cli(compareArgs(base.assessment, cand.assessment, "--json"))
    ).json<ComparisonReport>();
    const criteria = report.cases.find((c) => c.caseKey === "a")?.criteria ?? [];
    expect(criteria.find((x) => x.criterion === "u")).toMatchObject({
      inapplicableOnBothSides: true,
      label: null,
      changed: false,
    });
    expect(criteria.find((x) => x.criterion === "g")?.inapplicableOnBothSides).toBe(false);
  });
});

describe("a comparison with cases on one side only", () => {
  test("names the distinct cases and the shared cases apart, so no count reads as the other", async () => {
    const project = cli.create();
    const row = (id: string, state: "passed" | "failed") => ({ id, trials: [{ results: { g: state } }] });
    const base = directPopulation({
      runId: "base",
      cases: [row("a", "passed"), row("b", "passed"), row("c", "passed"), row("only-base", "passed")],
    });
    const cand = directPopulation({
      runId: "cand",
      cases: [row("a", "passed"), row("b", "passed"), row("c", "failed"), row("only-cand", "passed")],
    });
    const store = openStore({ project: "demo", path: project.storePath });
    store.importRecords(base.records);
    store.importRecords(cand.records);
    store.close();

    const text = (await project.cli(compareArgs(base.assessment, cand.assessment))).stdout;

    // The alignment table counts the 3 shared cases; the case list counts all 5 distinct ones.
    expect(text).toMatch(
      /shared cases that differ in alignment, expectations, status, or a criterion tally\s+1 of 3/,
    );
    expect(text).toContain(
      "CASES: 3 of 5 distinct cases differ (2 on one side only, 1 of 3 shared cases differ in alignment, expectations, status, or a criterion tally); 2 unchanged and not listed",
    );
    expect(text).not.toMatch(/differ in alignment, expectations, status, or a criterion tally\s+\d+ of 5/);
    expect(text.match(/^ {2}(c|only-base|only-cand) {2}/gm)).toHaveLength(3);
  });
});

describe("a case limit with cases that differ only in expectations", () => {
  test("lists a changed result ahead of them", async () => {
    const project = cli.create();
    const row = (id: string, g: "passed" | "failed", expectations: string) => ({
      id,
      trials: [{ results: { g }, expectations }],
    });
    const base = directPopulation({
      runId: "base",
      cases: [row("a", "passed", "v1"), row("b", "passed", "v1")],
    });
    const cand = directPopulation({
      runId: "cand",
      cases: [row("a", "passed", "v2"), row("b", "failed", "v1")],
    });
    importRows(project, base, cand);

    const text = (await project.cli(compareArgs(base.assessment, cand.assessment, "--cases", "1"))).stdout;

    expect(text).toContain("CASES: 2 of 2 distinct cases differ");
    expect(text).toContain('"g": both 0, baseline only 1, candidate only 0, neither 0, not counted 1');
    expect(text).toMatch(/^ {2}b {2}/m);
    expect(text).not.toMatch(/^ {2}a {2}/m);
  });
});

describe("a metric the sides declare with different directions", () => {
  const metric = (direction: "higher_is_better" | "lower_is_better", value: number): Metric => ({
    name: "pass_rate",
    unit: known("fraction"),
    direction,
    aggregation: "rate",
    value: { state: "computed", value },
  });

  test("shows both definitions, the delta, and the flag, without a label", async () => {
    const project = cli.create();
    const cases = [{ id: "a", trials: [{ results: { g: "passed" as const } }] }];
    const base = directPopulation({
      runId: "base",
      cases,
      metrics: [metric("higher_is_better", 0.5)],
    });
    const cand = directPopulation({
      runId: "cand",
      cases,
      metrics: [metric("lower_is_better", 0.7)],
    });
    const store = openStore({ project: "demo", path: project.storePath });
    store.importRecords(base.records);
    store.importRecords(cand.records);
    store.close();

    const text = (await project.cli(compareArgs(base.assessment, cand.assessment))).stdout;
    expect(text).toContain("- metric_directions_differ [both]");
    expect(text).toContain(
      "definition differs: baseline [unit fraction; higher_is_better; rate]; candidate [unit fraction; lower_is_better; rate]",
    );
    expect(text).toMatch(/pass_rate: baseline 0\.5000, candidate 0\.7000, delta 0\.2000/);
    // A pair that declares one direction prints one definition.
    expect(text).not.toContain("pass_rate [unit");
  });
});

describe("arms of one run against each other", () => {
  test("compares two arms with counts and denominators and the configuration difference as a note", async () => {
    const project = cli.create();
    const c = await correction(project);
    const arms = (await assessments(project)).filter(
      (a) => a.run.runId === c.before.runId && a.label === "original",
    );
    const a0 = arms.find((a) => a.armId === "A0-current");
    const a1 = arms.find((a) => a.armId === "A1-terse");
    if (a0 === undefined || a1 === undefined) throw new Error("expected two arms");
    const result = await project.cli(compareArgs(a0.id, a1.id));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("- configuration_differs [both]");
    expect(result.stdout).toMatch(/matched \(same key and digest\)\s+25 of 25/);
  });
});

describe("--json", () => {
  test("prints the report as is, the same bytes every time", async () => {
    const project = cli.create();
    const c = await correction(project);
    const first = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--json"));
    const second = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--json"));
    expect(first.stderr).toBe("");
    expect(first.code).toBe(0);
    expect(second.stdout).toBe(first.stdout);

    const report = first.json<ComparisonReport>();
    expect(report.kind).toBe("comparison");
    expect(report.reportVersion).toBe(1);
    expect(report.policy).toBeNull();
    expect(report.labels.state).toBe("no_policy");
    expect(report.comparability.status).toBe("incomparable");
    expect(report.cases).toHaveLength(25);
    // --cases only shapes the text.
    const capped = await project.cli(
      compareArgs(c.beforeOriginal, c.afterReviewed, "--json", "--cases", "1"),
    );
    expect(capped.stdout).toBe(first.stdout);
  });

  test("links every case change to records that exist in the store", async () => {
    const project = cli.create();
    const c = await correction(project);
    const report = (
      await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--json"))
    ).json<ComparisonReport>();
    const changed = report.cases.filter((x) => x.changed);
    expect(changed.length).toBeGreaterThan(0);

    const store = openStore({ project: "demo", path: project.storePath });
    try {
      for (const entry of changed) {
        for (const side of [entry.baseline, entry.candidate]) {
          expect(side?.evidence.length).toBeGreaterThan(0);
          for (const link of side?.evidence ?? []) {
            expect(store.getVersion(link.observation)?.record.kind).toBe("observation");
            if (link.evaluation !== null) {
              expect(store.getVersion(link.evaluation)?.record.kind).toBe("evaluation");
            }
          }
        }
      }
    } finally {
      store.close();
    }
  });
});

describe("a summaries-only pair", () => {
  test("reports per-case overlap as unavailable, and withholds metrics when the contexts differ", async () => {
    const project = cli.create();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({ sequence: 2, context: { prompt_version: "prompt-v2" } });
    importRows(project, a, b);

    const result = await project.cli(compareArgs(a.assessment, b.assessment));
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const text = result.stdout;
    expect(text).toContain("COMPARABILITY: INCOMPARABLE");
    expect(text).toContain("ALIGNMENT: unavailable");
    expect(text).toContain("a stated limit of the evidence, not an error");
    expect(text).toContain("population   unavailable: the source keeps no per-case results");
    expect(text).toContain("- per_case_data_unavailable [baseline]");
    expect(text).toContain("- context_differs");
    expect(text).toContain("no delta (withheld)");
    expect(text).toContain("CASES: none (per-case alignment is unavailable)");
    expect(text).not.toMatch(/delta -?\d/);
  });

  test("compares the metrics when both rows state one context, without any label", async () => {
    const project = cli.create();
    const a = summaryComparisonRow({ sequence: 1 });
    const b = summaryComparisonRow({ sequence: 2, metrics: { keep_agreement_confident: 0.95 } });
    importRows(project, a, b);

    const result = await project.cli(compareArgs(a.assessment, b.assessment));
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(
      /keep_agreement_confident \[unit fraction; higher_is_better; rate\]: baseline 0\.9000, candidate 0\.9500, delta 0\.0500/,
    );
    expect(result.stdout).toContain("ALIGNMENT: unavailable");
    expect(result.stdout).not.toMatch(/\blabel (improved|regressed)\b/);
    expect(result.stdout).toContain("No policy: no improvement or regression labels");
  });
});

describe("--select", () => {
  test("reads another stored version of a conflicting observation, and says so", async () => {
    const project = cli.create();
    const c = await correction(project);
    const copy = copySource(c.before.location, project.directory());
    alterSource(copy);
    const conflicted = await project.cli(["import", copy]);
    expect(conflicted.code).toBe(9);

    const plain = (
      await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--json"))
    ).json<ComparisonReport>();
    expect(plain.baseline.coverage.units.observed).toMatchObject({ trials: 50, completed: 50, failed: 0 });
    expect(plain.comparability.flags.some((f) => f.code === "conflicting_versions")).toBe(true);

    const store = openStore({ project: "demo", path: project.storePath });
    let other: string;
    try {
      const altered = store
        .listObservations({
          run: { suite: "answers", key: { scheme: "native", runId: c.before.runId } },
          armId: "A0-current",
        })
        .find((o) => o.conflict);
      if (altered?.versions[1] === undefined) throw new Error("expected a conflicted trial");
      other = altered.versions[1].id;
    } finally {
      store.close();
    }

    const selected = await project.cli(
      compareArgs(c.beforeOriginal, c.afterReviewed, "--select", other, "--json"),
    );
    expect(selected.code).toBe(0);
    expect(selected.json<ComparisonReport>().baseline.coverage.units.observed).toMatchObject({
      trials: 50,
      completed: 49,
      failed: 1,
    });
    const text = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--select", other));
    expect(text.stdout).toContain("- evaluation_of_other_version [baseline]");
  });

  test("refuses an id that is not stored, and a record that is not a run or an observation", async () => {
    const project = cli.create();
    const c = await correction(project);
    const missing = await project.cli(
      compareArgs(c.beforeOriginal, c.afterReviewed, "--select", `observation:sha256:${"0".repeat(64)}`),
    );
    expect(missing.code).toBe(8);
    expect(missing.stderr).toContain("is not a stored record version");

    const wrongKind = await project.cli(
      compareArgs(c.beforeOriginal, c.afterReviewed, "--select", c.afterOriginal),
    );
    expect(wrongKind.code).toBe(2);
    expect(wrongKind.stderr).toContain("is an assessment record");
    expect(wrongKind.stderr).toContain("a stored version of a run or an observation");
    // An evaluation is never selectable, so no text offers it.
    expect(wrongKind.stderr).not.toContain("evaluation");
    const help = await project.cli(["--help"]);
    const selectHelp = help.stdout.slice(help.stdout.indexOf("--select"), help.stdout.indexOf("--cases"));
    expect(selectHelp).toContain("stored version of a run or an observation");
    expect(selectHelp).not.toContain("evaluation");
  });
});

describe("--select of a record the comparison does not read", () => {
  test("is a usage error naming the record, for an unrelated observation and for an evaluation", async () => {
    const project = cli.create();
    const c = await correction(project);
    const store = openStore({ project: "demo", path: project.storePath });
    let unrelated: { id: string; identity: string };
    let evaluation: { id: string; identity: string };
    try {
      // An observation of the other arm of the same run: stored, but not part of either compared assessment.
      const other = store.listObservations({
        run: { suite: "answers", key: { scheme: "native", runId: c.before.runId } },
        armId: "A1-terse",
      })[0];
      if (other === undefined) throw new Error("expected an observation of the other arm");
      unrelated = { id: other.id, identity: other.identity };
      const assessment = store.getVersion(c.beforeOriginal as RecordId);
      if (assessment?.record.kind !== "assessment") throw new Error("expected an assessment");
      const member = assessment.record.members[0];
      const judged = member === undefined ? undefined : store.getVersion(member.evaluation);
      if (judged === undefined) throw new Error("expected a member evaluation");
      evaluation = { id: judged.id, identity: judged.identity };
    } finally {
      store.close();
    }

    for (const [name, selected] of [
      ["an observation of an unrelated arm", unrelated],
      ["an evaluation", evaluation],
    ] as const) {
      const result = await project.cli(
        compareArgs(c.beforeOriginal, c.afterReviewed, "--select", selected.id),
      );
      expect(result.code, name).toBe(2);
      expect(result.stdout, name).toBe("");
      expect(result.stderr, name).toContain("does not read");
      expect(result.stderr, name).toContain(selected.identity);
    }
    // An evaluation gets the same refusal as any record the comparison does not read, not a kind of its own.
    const unreadMessage = (text: string) => text.replace(/\(.*\)/, "(...)").split("\n")[0];
    const refusals = await Promise.all(
      [unrelated, evaluation].map((selected) =>
        project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--select", selected.id)),
      ),
    );
    expect(unreadMessage(refusals[1]?.stderr ?? "")).toBe(unreadMessage(refusals[0]?.stderr ?? ""));
    const asJson = await project.cli(
      compareArgs(c.beforeOriginal, c.afterReviewed, "--select", unrelated.id, "--json"),
    );
    expect(asJson.code).toBe(2);
    expect(JSON.parse(asJson.stderr)).toMatchObject({ error: { code: 2 } });
  });
});

describe("refusals", () => {
  test("an assessment that is not stored, or a run named as a side, is not found (exit 8)", async () => {
    const project = cli.create();
    const c = await correction(project);
    const unknown = await project.cli(compareArgs(c.beforeOriginal, `assessment:sha256:${"0".repeat(64)}`));
    expect(unknown.code).toBe(8);
    expect(unknown.stdout).toBe("");
    expect(unknown.stderr).toContain("assessment:sha256:");

    const run = await project.cli(compareArgs(c.beforeOriginal, c.after.runId));
    expect(run.code).toBe(8);
    expect(run.stderr).toContain("names a run, not an assessment");

    const asJson = await project.cli(compareArgs(c.beforeOriginal, c.after.runId, "--json"));
    expect(asJson.code).toBe(8);
    expect(JSON.parse(asJson.stderr)).toMatchObject({ error: { code: 8 } });
  });

  test("a project with no store is not found, and no store is created", async () => {
    const project = cli.create();
    const result = await project.cli(
      compareArgs(`assessment:sha256:${"1".repeat(64)}`, `assessment:sha256:${"2".repeat(64)}`),
    );
    expect(result.code).toBe(8);
    expect(result.stderr).toContain("nothing to compare");
    expect(existsSync(project.storePath)).toBe(false);
  });

  test("a restricted project is refused (exit 6) with the reason, and the evidence is not shown", async () => {
    const project = cli.create();
    const c = await correction(project);
    expect((await project.cli(["restrict", "--reason", "held-out answers"])).code).toBe(0);

    const result = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed));
    expect(result.code).toBe(6);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("held-out answers");

    const json = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--json"));
    expect(json.code).toBe(6);
    expect(json.stdout).toBe("");

    await project.cli(["unrestrict"]);
    expect((await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed))).code).toBe(0);
  });

  test("needs both sides, and takes no positional argument or unknown option (exit 2)", async () => {
    const project = cli.create();
    const c = await correction(project);
    const noCandidate = await project.cli(["compare", "--baseline", c.beforeOriginal]);
    expect(noCandidate.code).toBe(2);
    expect(noCandidate.stderr).toContain("compare needs both sides");

    expect((await project.cli(["compare"])).code).toBe(2);
    expect((await project.cli([...compareArgs(c.beforeOriginal, c.afterReviewed), "extra"])).code).toBe(2);
    const policy = await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--policy", "x"));
    expect(policy.code).toBe(2);
    // The other commands do not take the compare options.
    expect((await project.cli(["list", "--baseline", c.beforeOriginal])).code).toBe(2);
  });

  test("reads without writing: the store file is byte for byte the same afterwards", async () => {
    const project = cli.create();
    const c = await correction(project);
    const before = readFileSync(project.storePath);
    const mtime = statSync(project.storePath).mtimeMs;
    expect((await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed))).code).toBe(0);
    expect((await project.cli(compareArgs(c.beforeOriginal, c.afterReviewed, "--json"))).code).toBe(0);
    expect(statSync(project.storePath).mtimeMs).toBe(mtime);
    expect(readFileSync(project.storePath).equals(before)).toBe(true);
  });
});
