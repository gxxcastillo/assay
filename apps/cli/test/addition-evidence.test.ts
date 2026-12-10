import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { AssessmentEvidenceReport, ProjectListing, RunReport } from "@assay/inspect";
import { useCli } from "./support/harness";
import type { TestProject } from "./support/harness";

// `assay show` and `assay list` once a later scoring has been added to an imported execution.

const cli = useCli();
const EXAMPLES = join(import.meta.dir, "..", "..", "..", "libs", "results", "examples");
const ADAPTER = join(EXAMPLES, "adapter.ts");
const JUDGMENTS = "evidence/judgments.jsonl";

const listing = (directory: string, path: string) => {
  const bytes = readFileSync(join(directory, path));
  return { path, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length };
};

type Verdict = { scoring: string };
type Manifest = {
  addition?: string;
  cases: unknown;
  assessments: { scoring: string; evaluator: Record<string, unknown> }[];
  artifacts: unknown[];
};

/** The per-case example, and a later scoring of it that adds one judgments file of its own. */
function deliveries(project: TestProject) {
  const base = join(project.directory(), "base");
  cpSync(join(EXAMPLES, "per-case"), base, { recursive: true });
  const added = join(project.directory(), "added");
  cpSync(base, added, { recursive: true });
  writeFileSync(join(added, JUDGMENTS), "invented judgments\n");
  const rows = readFileSync(join(added, "cases.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const row = JSON.parse(line) as { verdicts: Verdict[] };
      row.verdicts = row.verdicts.slice(0, 1).map((v) => ({ ...v, scoring: "judge" }));
      return `${JSON.stringify(row)}\n`;
    });
  writeFileSync(join(added, "cases.jsonl"), rows.join(""));
  const path = join(added, "research-results.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  manifest.addition = "judge-reading";
  manifest.cases = listing(added, "cases.jsonl");
  manifest.assessments = manifest.assessments
    .filter((a) => a.scoring === "strict")
    .map((a) => ({ ...a, scoring: "judge", evaluator: { ...a.evaluator, id: "reading-study-judge" } }));
  manifest.artifacts = [{ role: "judgments", ...listing(added, JUDGMENTS) }];
  const answers = "evidence/answers.jsonl";
  const readings = "evidence/readings-by-case.jsonl";
  manifest.artifacts.push(
    { role: "answers", ...listing(added, answers) },
    { role: "readings", ...listing(added, readings) },
  );
  writeFileSync(path, JSON.stringify(manifest));
  return { base, added };
}

async function ok(project: TestProject, ...args: string[]): Promise<string> {
  const result = await project.cli(args);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return result.stdout;
}

const json = async <T>(project: TestProject, ...args: string[]): Promise<T> =>
  JSON.parse(await ok(project, ...args, "--json")) as T;

/** The lines of the shared-files section of a text view. */
const sharedSection = (text: string) => /\nSHARED RUN ARTIFACTS[\s\S]*?\n\n/.exec(`${text}\n\n`)?.[0] ?? "";

test("show names the addition that brought each of its files, and list counts the same conflicts", async () => {
  const project = cli.create({ adapter: { module: ADAPTER, options: { example: "per-case" } } });
  const { base, added } = deliveries(project);
  await ok(project, "import", base);
  const { runs } = await json<ProjectListing>(project, "list");
  const run = runs[0]?.key.runId as string;
  const alone = await ok(project, "show", run, "--artifacts");
  expect(alone).not.toContain("[addition ");
  const aloneReport = await json<RunReport>(project, "show", run);
  expect(aloneReport.sharedArtifacts.entries.some((e) => "addition" in e)).toBe(false);
  await ok(project, "import", added);

  const shared = sharedSection(await ok(project, "show", run, "--artifacts"));
  const marked = shared.split("\n").filter((line) => line.includes("[addition judge-reading]"));
  expect(marked).toHaveLength(3);
  for (const path of [JUDGMENTS, "research-results.json", "cases.jsonl"]) {
    expect(marked.filter((line) => line.includes(` ${path} (`))).toHaveLength(1);
  }
  expect(shared).not.toContain("research-results-addition");

  const report = await json<RunReport>(project, "show", run);
  const own = report.sharedArtifacts.entries.filter((e) => e.addition === "judge-reading");
  expect(own.map((e) => e.locator).sort()).toEqual(["cases.jsonl", JUDGMENTS, "research-results.json"]);
  expect(own.every((e) => e.evidence === "shared_run" && e.availability === "referenced")).toBe(true);
  for (const entry of own) expect(Object.keys(entry)).toEqual(expect.arrayContaining(["id", "name"]));

  // The assessments of the execution and of the addition each show their own manifest.
  const { assessments } = await json<ProjectListing>(project, "list");
  const manifestOf = async (label: string) => {
    const id = assessments.find((a) => a.label === label && a.armId === "model-a/shared")?.id as string;
    const view = await json<AssessmentEvidenceReport>(project, "show", id, "--artifacts");
    const text = sharedSection(await ok(project, "show", id, "--artifacts"));
    expect(text.includes("[addition judge-reading]")).toBe(label === "judge");
    return view.sharedArtifacts.entries.filter((e) => e.locator === "research-results.json");
  };
  const first = await manifestOf("strict");
  const later = await manifestOf("judge");
  expect(first.map((e) => e.addition)).toEqual([undefined]);
  expect(later.map((e) => e.addition)).toEqual(["judge-reading"]);
  expect(first[0]?.contentDigest).toBe(listing(base, "research-results.json").digest);
  expect(later[0]?.contentDigest).toBe(listing(added, "research-results.json").digest);

  // Other content under the same addition name is a conflict in both views.
  const path = join(added, "research-results.json");
  writeFileSync(join(added, JUDGMENTS), "edited judgments\n");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Manifest;
  manifest.artifacts[0] = { role: "judgments", ...listing(added, JUDGMENTS) };
  writeFileSync(path, JSON.stringify(manifest));
  const reimport = await project.cli(["import", added]);
  expect(reimport.stdout).toContain(`addition judge-reading: ${JUDGMENTS}`);
  expect(reimport.stdout).not.toContain("research-results-addition");
  const shown = await ok(project, "show", run);
  expect(shown).toContain(`addition judge-reading to ${run}`);
  expect(shown).not.toContain("research-results-addition");
  expect(shown).toContain("CONFLICTS (3)");
  expect(shown.slice(shown.indexOf("CONFLICTS (3)"))).toContain("judge-reading");
  expect((await json<ProjectListing>(project, "list")).runs.map((r) => r.conflicts)).toEqual([3]);

  rmSync(added, { recursive: true });
  const gone = await json<RunReport>(project, "show", run);
  expect(
    gone.sharedArtifacts.entries.filter((e) => e.addition !== undefined && e.availability === "missing"),
  ).toHaveLength(gone.sharedArtifacts.entries.filter((e) => e.addition !== undefined).length);
});

test("a run first stored from an addition names that source in words", async () => {
  const project = cli.create({ adapter: { module: ADAPTER, options: { example: "per-case" } } });
  const { added } = deliveries(project);
  await ok(project, "import", added);
  const run = (await json<ProjectListing>(project, "list")).runs[0]?.key.runId as string;

  for (const args of [["show", run], ["list"]]) {
    const text = await ok(project, ...args);
    expect(text).toContain(`addition judge-reading to ${run}`);
    expect(text).not.toContain("research-results-addition");
  }
});

test("a run first stored from an addition has no recorded calls, before and after its own results", async () => {
  const project = cli.create({ adapter: { module: ADAPTER, options: { example: "per-case" } } });
  const { base, added } = deliveries(project);
  const message = "Call counts and billed cost are unavailable for this research result.";

  for (const source of [added, base]) {
    await ok(project, "import", source);
    const [listed] = (await json<ProjectListing>(project, "list")).runs;
    const run = listed?.key.runId as string;
    const report = await json<RunReport>(project, "show", run);
    for (const view of [listed, report]) {
      expect(view?.callsRecorded).toBe(false);
      expect(view?.warnings.find((w) => w.code === "no_calls_recorded")?.message).toBe(message);
    }
    const arm = report.arms[0]?.armId as string;
    for (const args of [["list"], ["show", run], ["show", run, "--arm", arm, "--trials"]]) {
      const text = await ok(project, ...args);
      expect(text).toContain("calls and cost: missing");
      expect(text).toContain(message);
      expect(text).not.toMatch(/\bcalls \d|billed \$|Zero calls/);
    }
  }
  for (const source of [added, base]) {
    expect(await ok(project, "import", source)).toContain("stored 0,");
  }
});
