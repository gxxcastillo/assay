import { createHash } from "node:crypto";
import { appendFileSync, cpSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { AssessmentEvidenceReport, ObservationReport, ProjectListing, RunReport } from "@assay/inspect";
import { recordId } from "@assay/records";
import type { AnyRecord } from "@assay/records";
import { openStore } from "@assay/store";
import { NOW, useCli } from "./support/harness";
import type { TestProject } from "./support/harness";

// Following the evidence from `assay show` and `assay compare`, over the two invented research-results
// examples, imported through the CLI.

const cli = useCli();
// The example files and the adapter that reads them are named by path, as a project's own would be.
const EXAMPLES = join(import.meta.dir, "..", "..", "..", "libs", "results", "examples");
const ADAPTER = join(EXAMPLES, "adapter.ts");

/** A writable copy of an invented example. */
function copyExample(project: TestProject, name: "per-case" | "aggregate-only"): string {
  const directory = join(project.directory(), name);
  cpSync(join(EXAMPLES, name), directory, { recursive: true });
  return directory;
}

const listing = (directory: string, path: string) => {
  const bytes = readFileSync(join(directory, path));
  return { path, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, size: bytes.length };
};

/** The per-case example with one answer file of its own for each case, so outputs can be told apart. */
function perCaseSource(project: TestProject): string {
  const directory = copyExample(project, "per-case");
  const own: string[] = [];
  const rows = readFileSync(join(directory, "cases.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line, index) => {
      const path = `evidence/case-${index}.txt`;
      writeFileSync(join(directory, path), `answer ${index}\n`);
      own.push(path);
      return `${JSON.stringify({ ...(JSON.parse(line) as object), evidence: [path] })}\n`;
    });
  writeFileSync(join(directory, "cases.jsonl"), rows.join(""));
  const manifestPath = join(directory, "research-results.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    cases: unknown;
    artifacts: unknown[];
  };
  manifest.cases = listing(directory, "cases.jsonl");
  for (const path of own) manifest.artifacts.push({ role: "answer", ...listing(directory, path) });
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return directory;
}

async function ok(project: TestProject, ...args: string[]): Promise<string> {
  const result = await project.cli(args);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return result.stdout;
}

const json = async <T>(project: TestProject, ...args: string[]): Promise<T> =>
  JSON.parse(await ok(project, ...args, "--json")) as T;

async function setUp(example: "per-case" | "aggregate-only") {
  const project = cli.create({ adapter: { module: ADAPTER, options: { example } } });
  const source = example === "per-case" ? perCaseSource(project) : copyExample(project, example);
  await ok(project, "import", source);
  const { runs, assessments } = await json<ProjectListing>(project, "list");
  const run = runs[0]?.key.runId as string;
  const assessment = (armId: string, label: string) => {
    const found = assessments.find((a) => a.armId === armId && a.label === label);
    if (found === undefined) throw new Error(`no assessment ${armId} ${label}`);
    return found.id;
  };
  return { project, source, run, assessments, assessment };
}

const listed = (text: string, name: string) => text.includes(` ${name} (`);

function contents(root: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((path) => statSync(join(root, path)).isFile())
      .sort()
      .map((path) => [path, readFileSync(join(root, path), "base64")]),
  );
}

describe("per-case evidence", () => {
  test("an observation id copied from compare shows that trial's outputs and nothing else", async () => {
    const { project, assessment } = await setUp("per-case");
    const compared = await ok(
      project,
      "compare",
      "--baseline",
      assessment("model-a/shared", "strict"),
      "--candidate",
      assessment("model-a/independent", "strict"),
      "--cases",
      "all",
    );
    const copied = compared.match(/observation:sha256:[0-9a-f]{12}/)?.[0] as string;
    expect(copied).toBeDefined();

    const report = await json<ObservationReport>(project, "show", copied, "--artifacts");
    expect(report.id.startsWith(copied)).toBe(true);
    expect(report.artifacts.total).toBe(1);
    const own = report.artifacts.entries[0]?.name as string;

    const text = await ok(project, "show", copied, "--artifacts");
    expect(text).toContain(`arm         ${report.armId}`);
    expect(text).toContain(`case        ${report.caseId}`);
    expect(text).toContain("repetition  ");
    expect(text).toContain("outcome     completed");
    expect(text).toContain("run         run:sha256:");
    expect(text).toContain("TRIAL ARTIFACTS (1, verified now");
    expect(listed(text, own)).toBe(true);
    expect(text.match(/ evidence\/\S+ \(/g)).toHaveLength(1);
    expect(text).not.toContain("SHARED RUN ARTIFACTS");
  });

  test("a version other than the first stored is marked as the one shown, not as the default", async () => {
    const { project, source, assessment } = await setUp("per-case");
    const first = assessment("model-a/shared", "strict");
    writeFileSync(join(source, "evidence/case-0.txt"), "another answer\n");
    const manifestPath = join(source, "research-results.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { artifacts: { path: string }[] };
    const at = manifest.artifacts.findIndex((a) => a.path === "evidence/case-0.txt");
    manifest.artifacts[at] = { ...manifest.artifacts[at], ...listing(source, "evidence/case-0.txt") };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect((await project.cli(["import", source])).stderr).toBe("");
    const versions = (
      await json<AssessmentEvidenceReport>(project, "show", first)
    ).conflicts[0]?.versions.map((v) => v.id) as string[];
    const second = versions.find((id) => id !== first) as string;

    const scored = await json<AssessmentEvidenceReport>(project, "show", second);
    const judged = scored.artifacts.entries.find((e) => e.name === "evidence/case-0.txt");
    for (const id of [second, judged?.observationId as string]) {
      const text = await ok(project, "show", id);
      expect(text).toContain("(shown here)");
      expect(text).not.toContain("(shown by default)");
    }
  });

  test("an assessment shows only its members' outputs as trial evidence, and the run's files as shared", async () => {
    const { project, run, assessment } = await setUp("per-case");
    const id = assessment("model-a/independent", "strict");
    const report = await json<AssessmentEvidenceReport>(project, "show", id, "--members");
    expect(report.kind).toBe("assessment");
    expect(Object.keys(report)).toEqual(
      expect.arrayContaining(["project", "assessment", "run", "warnings", "conflicts"]),
    );
    // The arm's third case failed, so the assessment judged two of its three trials.
    expect(report.artifacts.total).toBe(2);

    const text = await ok(project, "show", id, "--artifacts");
    for (const index of [3, 4]) expect(listed(text, `evidence/case-${index}.txt`)).toBe(true);
    for (const index of [0, 1, 2, 5]) expect(listed(text, `evidence/case-${index}.txt`)).toBe(false);
    expect(text).toMatch(
      /case-3\.txt .*\[arm model-a\/independent, case \S+, repetition 0; observation:sha256:/,
    );
    expect(text).toContain("SHARED RUN ARTIFACTS (");

    const arm = await ok(project, "show", run, "--arm", "model-a/shared", "--artifacts");
    expect(listed(arm, "evidence/case-0.txt")).toBe(true);
    expect(listed(arm, "evidence/case-3.txt")).toBe(false);
    expect(arm).toContain("SHARED RUN ARTIFACTS (");
    expect(arm).toContain("not the evidence of any one arm");
  });

  test("the default text counts healthy files, names the exceptions, and leaves the rest to --artifacts", async () => {
    const { project, source, run } = await setUp("per-case");
    const healthy = await ok(project, "show", run);
    expect(healthy).toContain(
      "TRIAL ARTIFACTS (6, verified now against the files they point at): referenced 6",
    );
    expect(healthy).toContain("(none needs attention; use --artifacts to list every one)");
    expect(healthy).not.toContain("evidence/case-0.txt");
    expect(healthy).not.toContain("research-results.json (");
    expect(healthy).toContain("--trials lists each trial");
    expect(healthy).toContain("`assay show <assessment id>`");

    appendFileSync(join(source, "evidence/case-0.txt"), "altered\n");
    rmSync(join(source, "evidence/score.py.txt"));
    const after = await ok(project, "show", run);
    expect(after).toMatch(/changed +evidence\/case-0\.txt .*case \S+/);
    expect(after).toMatch(/missing +evidence\/score\.py\.txt /);
    expect(after).not.toContain("evidence/case-1.txt");

    const trials = await ok(project, "show", run, "--trials");
    const id = trials.match(/observation:sha256:[0-9a-f]{12}$/m)?.[0] as string;
    expect((await json<ObservationReport>(project, "show", id)).kind).toBe("observation");
  });

  test("flags that do not apply to the subject are refused", async () => {
    const { project, run, assessment } = await setUp("per-case");
    const scored = assessment("model-a/shared", "strict");
    const observation = (await json<RunReport>(project, "show", run)).trials[0]?.id as string;
    for (const [subject, flags] of [
      [scored, ["--arm", "model-a/shared"]],
      [scored, ["--trials"]],
      [observation, ["--arm", "model-a/shared"]],
      [observation, ["--trials"]],
      [observation, ["--members"]],
    ] as const) {
      const result = await project.cli(["show", subject, ...flags]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`${flags[0]} does not apply to an`);
      expect(result.stderr).toContain("--artifacts");
    }
  });
});

describe("an observation without its run record", () => {
  test("is shown, and exported, by its id", async () => {
    const project = cli.create({ adapter: { module: ADAPTER, options: { example: "per-case" } } });
    const { default: adapter } = (await import(ADAPTER)) as {
      default: (options: { example: "per-case" }) => {
        import: (request: object) => Promise<{ records: AnyRecord[] }>;
      };
    };
    const request = { project: "demo", location: perCaseSource(project), importedAt: NOW };
    const { records } = await adapter({ example: "per-case" }).import(request);
    const orphaned = records.filter(
      (r) => r.kind === "source" || r.kind === "artifact" || r.kind === "observation",
    );
    const store = openStore({ project: "demo", path: project.storePath });
    store.importRecords(orphaned);
    store.close();
    const observation = orphaned.find((r) => r.kind === "observation");
    if (observation === undefined) throw new Error("no observation");
    const id = recordId(observation);

    expect(await ok(project, "show", id)).toContain("run record not stored");
    const bundle = join(project.directory(), "bundle.json");
    await ok(project, "export", "--observation", id, "--to", bundle);
    expect(readFileSync(bundle, "utf8")).toContain(id);
  });
});

describe("totals-only evidence", () => {
  test("the manifest and supporting file show under the run and the assessment, labelled shared", async () => {
    const { project, run, assessments } = await setUp("aggregate-only");
    const report = await json<RunReport>(project, "show", run);
    for (const key of [
      "kind",
      "project",
      "id",
      "identity",
      "suite",
      "key",
      "status",
      "selection",
      "warnings",
      "arms",
      "outcomes",
      "calls",
      "trials",
      "failures",
      "artifacts",
      "assessments",
      "conflicts",
    ]) {
      expect(report).toHaveProperty(key);
    }
    for (const subject of [run, assessments[0]?.id as string]) {
      const text = await ok(project, "show", subject, "--artifacts");
      expect(text).toContain("TRIAL ARTIFACTS (0, verified now against the files they point at): none");
      expect(text).toContain("SHARED RUN ARTIFACTS (3, verified now");
      expect(listed(text, "research-results.json")).toBe(true);
      expect(listed(text, "evidence/report.txt")).toBe(true);
      expect(text).toContain("shared by the whole run");
      expect(await ok(project, "show", subject)).not.toContain("evidence/report.txt (");
    }
  });
});

describe("what showing evidence may not do", () => {
  test("changes nothing in the store or the files, and keeps the project's controls", async () => {
    const { project, source, run, assessments } = await setUp("per-case");
    const observation = (await json<RunReport>(project, "show", run)).trials[0]?.id as string;
    appendFileSync(join(source, "evidence/case-0.txt"), "altered\n");
    const before = { files: contents(source), store: contents(join(project.xdg, "assay")) };
    for (const subject of [run, assessments[0]?.id as string, observation]) {
      await ok(project, "show", subject, "--artifacts");
      await ok(project, "show", subject, "--json");
    }
    expect({ files: contents(source), store: contents(join(project.xdg, "assay")) }).toEqual(before);
    expect(await ok(project, "show")).toContain("restrict");
  });

  test("a restricted project refuses all three subjects before looking at any file", async () => {
    const { project, source, run, assessments } = await setUp("per-case");
    const observation = (await json<RunReport>(project, "show", run)).trials[0]?.id as string;
    await ok(project, "restrict", "--reason", "invented reason");
    // With the files gone, a report that had verified them would say so.
    rmSync(source, { recursive: true });
    for (const subject of [run, assessments[0]?.id as string, observation]) {
      const result = await project.cli(["show", subject, "--artifacts"]);
      expect(result.code).toBe(6);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("invented reason");
    }
    await ok(project, "show");
  });
});
