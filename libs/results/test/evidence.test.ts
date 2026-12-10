import { describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AmbiguousSubjectError,
  SubjectNotFoundError,
  inspectAssessmentEvidence,
  inspectObservation,
  inspectRun,
  listProject,
  resolveEvidenceSubject,
  resolveSubject,
} from "@assay/inspect";
import type { EvidenceFile, FileReport } from "@assay/inspect";
import { recordId } from "@assay/records";
import type { AnyRecord, AssessmentRecord, RecordId, SourceRecord } from "@assay/records";
import { ProjectRestrictedError } from "@assay/store";
import type { Store } from "@assay/store";
import { useWorkspace } from "@assay/testing/workspace";
import { importResults } from "../src/index";
import type { ResultsDeclaration } from "../src/index";
import { EXAMPLES, copyExample, editCases, editManifest, listing } from "./support";

const workspace = useWorkspace("demo");

async function importInto(store: Store, directory: string, declaration: ResultsDeclaration) {
  const { records } = await importResults(
    { project: "demo", location: directory, importedAt: "2026-04-01T00:00:00Z" },
    declaration,
  );
  store.importRecords(records);
  const assessment = (armId: string, label: string) => {
    const found = records.find((r) => r.kind === "assessment" && r.armId === armId && r.label === label);
    if (found === undefined) throw new Error(`no assessment ${armId} ${label}`);
    return { id: recordId(found) as RecordId<"assessment">, record: found as AssessmentRecord };
  };
  const run = records.find((r) => r.kind === "run");
  if (run?.kind !== "run") throw new Error("no run");
  return { records, assessment, ref: { suite: run.suite, key: run.key }, runVersion: recordId(run) };
}

const names = (report: FileReport<EvidenceFile>) => report.entries.map((e) => e.name).sort();
const entry = (report: FileReport<EvidenceFile>, name: string) => report.entries.find((e) => e.name === name);

/** The per-case example with one evidence file of its own for each case, so outputs can be told apart. */
function perCaseDirectory(): string {
  const directory = copyExample(workspace, "per-case");
  const own: string[] = [];
  editCases(directory, (rows) => {
    for (const [index, row] of rows.entries()) {
      const path = `evidence/case-${index}.txt`;
      writeFileSync(join(directory, path), `answer ${index}\n`);
      row.evidence = [path];
      own.push(path);
    }
  });
  editManifest(directory, (manifest) => {
    for (const path of own) manifest.artifacts.push({ role: "answer", ...listing(directory, path) });
  });
  return directory;
}

const SHARED_PER_CASE = [
  "cases.jsonl",
  "evidence/answers.jsonl",
  "evidence/export.py.txt",
  "evidence/readings-by-case.jsonl",
  "evidence/score.py.txt",
  "research-results.json",
];

const SHARED_TOTALS = ["evidence/evaluate.py.txt", "evidence/report.txt", "research-results.json"];

describe("per-case evidence", () => {
  test("a run lists trial outputs by arm and case, and its own files apart", async () => {
    const store = workspace.open();
    const { ref } = await importInto(store, perCaseDirectory(), EXAMPLES["per-case"]);

    const whole = await inspectRun(store, ref);
    expect(whole.artifacts.total).toBe(6);
    expect(names(whole.sharedArtifacts)).toEqual(SHARED_PER_CASE);
    expect(whole.sharedArtifacts.entries.every((e) => e.evidence === "shared_run")).toBe(true);

    const arm = await inspectRun(store, ref, { armId: "model-a/independent" });
    expect(names(arm.artifacts)).toEqual([
      "evidence/case-3.txt",
      "evidence/case-4.txt",
      "evidence/case-5.txt",
    ]);
    expect(arm.artifacts.entries[0]).toMatchObject({
      evidence: "trial_output",
      armId: "model-a/independent",
      availability: "referenced",
      attention: false,
    });
    expect(names(arm.sharedArtifacts)).toEqual(SHARED_PER_CASE);
  });

  test("an assessment lists only its members' outputs, and the run's files as shared", async () => {
    const store = workspace.open();
    const { assessment } = await importInto(store, perCaseDirectory(), EXAMPLES["per-case"]);
    const strict = assessment("model-a/shared", "strict").record;
    // An assessment of two of the arm's three cases.
    const subset: AssessmentRecord = { ...strict, label: "subset", members: strict.members.slice(0, 2) };
    store.importRecords([subset]);

    const report = await inspectAssessmentEvidence(store, recordId(subset) as RecordId<"assessment">);
    expect(names(report.artifacts)).toEqual(["evidence/case-0.txt", "evidence/case-1.txt"]);
    expect(report.artifacts.entries.map((e) => e.armId)).toEqual(["model-a/shared", "model-a/shared"]);
    expect(report.artifacts.entries.map((e) => e.caseId).sort()).toEqual(["q1/w1+w2", "q2/w1"]);
    expect(names(report.sharedArtifacts)).toEqual(SHARED_PER_CASE);
    expect(report.linkedArtifacts.total).toBe(0);
  });

  test("an observation is named by id or prefix and reports its own outputs", async () => {
    const store = workspace.open();
    const { ref } = await importInto(store, perCaseDirectory(), EXAMPLES["per-case"]);
    const trial = (await inspectRun(store, ref)).trials[4];
    if (trial === undefined) throw new Error("no trial");
    const prefix = trial.id.slice(0, "observation:sha256:".length + 12);

    for (const text of [trial.id, prefix]) {
      expect(resolveEvidenceSubject(store, text)).toEqual({ kind: "observation", id: trial.id });
    }
    // The commands that take a run or an assessment still refuse an observation.
    expect(() => resolveSubject(store, trial.id)).toThrow(SubjectNotFoundError);
    expect(() => resolveEvidenceSubject(store, "observation:sha256:0000000000")).toThrow(
      "observation record id",
    );

    const report = await inspectObservation(store, trial.id);
    expect(report).toMatchObject({
      kind: "observation",
      id: trial.id,
      key: trial.key,
      armId: "model-a/independent",
      caseId: "q2/w1",
      outcome: "completed",
      run: { key: ref.key },
      conflict: false,
    });
    expect(names(report.artifacts)).toEqual(["evidence/case-4.txt"]);
  });

  test("a prefix of two observations is ambiguous", () => {
    const ids = [`observation:sha256:abcd1${"0".repeat(59)}`, `observation:sha256:abcd2${"0".repeat(59)}`];
    const store = {
      listObservations: () => [{ versions: ids.map((id) => ({ id })) }],
    } as unknown as Store;
    expect(() => resolveEvidenceSubject(store, "observation:sha256:abcd")).toThrow(AmbiguousSubjectError);
    expect(resolveEvidenceSubject(store, "observation:sha256:abcd2")).toEqual({
      kind: "observation",
      id: ids[1] as RecordId<"observation">,
    });
  });

  test("an assessment follows the observation version it judged", async () => {
    const store = workspace.open();
    const first = perCaseDirectory();
    const second = join(workspace.directory(), "second");
    cpSync(first, second, { recursive: true });
    writeFileSync(join(second, "evidence/case-0.txt"), "another answer\n");
    editManifest(second, (manifest) => {
      const at = manifest.artifacts.findIndex((a: { path: string }) => a.path === "evidence/case-0.txt");
      manifest.artifacts[at] = { role: "answer", ...listing(second, "evidence/case-0.txt") };
    });
    const a = await importInto(store, first, EXAMPLES["per-case"]);
    const b = await importInto(store, second, EXAMPLES["per-case"]);
    const [older, newer] = [a, b].map((imported) => imported.assessment("model-a/shared", "strict"));
    if (older === undefined || newer === undefined) throw new Error("no assessments");
    expect(newer.id).not.toBe(older.id);

    for (const [assessment, directory] of [
      [older, first],
      [newer, second],
    ] as const) {
      const report = await inspectAssessmentEvidence(store, assessment.id);
      const file = entry(report.artifacts, "evidence/case-0.txt");
      expect(file?.contentDigest).toBe(listing(directory, "evidence/case-0.txt").digest);
      expect(file?.availability).toBe("referenced");
      expect(report.artifacts.total).toBe(3);
      expect(report.sharedArtifacts.total).toBe(SHARED_PER_CASE.length);
      expect(entry(report.sharedArtifacts, "research-results.json")?.contentDigest).toBe(
        listing(directory, "research-results.json").digest,
      );
    }

    const judged = (await inspectAssessmentEvidence(store, newer.id)).artifacts.entries.find(
      (e) => e.name === "evidence/case-0.txt",
    );
    if (judged === undefined) throw new Error("no judged file");
    const observation = await inspectObservation(store, judged.observationId);
    expect(observation.conflict).toBe(true);
    expect(observation.artifacts.entries.map((e) => e.id)).toEqual([judged.id]);
  });

  test("conflicts mark the file version this trial version lists, not the first stored", async () => {
    const store = workspace.open();
    const first = perCaseDirectory();
    const second = join(workspace.directory(), "second");
    cpSync(first, second, { recursive: true });
    writeFileSync(join(second, "evidence/case-0.txt"), "another answer\n");
    editManifest(second, (manifest) => {
      const at = manifest.artifacts.findIndex((a: { path: string }) => a.path === "evidence/case-0.txt");
      manifest.artifacts[at] = { role: "answer", ...listing(second, "evidence/case-0.txt") };
    });
    await importInto(store, first, EXAMPLES["per-case"]);
    const b = await importInto(store, second, EXAMPLES["per-case"]);
    const newer = await inspectAssessmentEvidence(store, b.assessment("model-a/shared", "strict").id);
    const judged = newer.artifacts.entries.find((e) => e.name === "evidence/case-0.txt");
    if (judged === undefined) throw new Error("no judged file");

    const report = await inspectObservation(store, judged.observationId);
    const shown = (kind: string) =>
      report.conflicts
        .find((c) => c.kind === kind)
        ?.versions.filter((v) => v.selected)
        .map((v) => v.id);
    expect(shown("observation")).toEqual([judged.observationId]);
    expect(shown("artifact")).toEqual([judged.id]);
  });

  test("a trial output of another suite's run from the same source is not a shared file", async () => {
    const store = workspace.open();
    const { records, ref } = await importInto(store, perCaseDirectory(), EXAMPLES["per-case"]);
    const run = records.find((r) => r.kind === "run");
    const observation = records.find((r) => r.kind === "observation");
    if (run?.kind !== "run" || observation?.kind !== "observation") throw new Error("no records");
    const answer = store.getVersion(observation.outputs[0]?.artifact as RecordId<"artifact">)?.record;
    if (answer?.kind !== "artifact") throw new Error("no output");
    const other: AnyRecord = { ...answer, name: "evidence/other-suite.txt" };
    store.importRecords([
      other,
      { ...run, suite: "elsewhere" },
      {
        ...observation,
        suite: "elsewhere",
        outputs: [{ role: "answer", artifact: recordId(other) as `artifact:sha256:${string}` }],
      },
    ]);

    expect(names((await inspectRun(store, ref)).sharedArtifacts)).toEqual(SHARED_PER_CASE);
    const elsewhere = await inspectRun(store, { ...ref, suite: "elsewhere" });
    expect(names(elsewhere.artifacts)).toEqual(["evidence/other-suite.txt"]);
    expect(names(elsewhere.sharedArtifacts)).toEqual(SHARED_PER_CASE);
  });

  test("an observation stored without its run record is still found by id", async () => {
    const source = workspace.open();
    const { records } = await importInto(source, perCaseDirectory(), EXAMPLES["per-case"]);
    const store = workspace.open();
    const orphaned = records.filter(
      (r) => r.kind === "source" || r.kind === "artifact" || r.kind === "observation",
    );
    store.importRecords(orphaned);
    expect(store.listRuns()).toEqual([]);
    const observation = orphaned.find((r) => r.kind === "observation");
    if (observation === undefined) throw new Error("no observation");
    const id = recordId(observation) as RecordId<"observation">;

    expect(resolveEvidenceSubject(store, id)).toEqual({ kind: "observation", id });
    const report = await inspectObservation(store, id);
    expect(report.run).toBeNull();
    expect(report.artifacts.total).toBe(1);
  });

  test("matching, changed and missing files are told apart, and nothing is written", async () => {
    const store = workspace.open();
    const directory = perCaseDirectory();
    const { ref, assessment } = await importInto(store, directory, EXAMPLES["per-case"]);
    appendFileSync(join(directory, "evidence/case-0.txt"), "edited\n");
    rmSync(join(directory, "evidence/score.py.txt"));
    const files = () =>
      (readdirSync(directory, { recursive: true }) as string[])
        .sort()
        .filter((path) => statSync(join(directory, path)).isFile())
        .map((path) => [path, readFileSync(join(directory, path), "utf8")]);
    const before = { files: files(), counts: store.counts() };

    const run = await inspectRun(store, ref);
    expect(run.artifacts.counts).toMatchObject({ referenced: 5, changed: 1, missing: 0 });
    expect(run.artifacts.attention).toBe(1);
    expect(run.sharedArtifacts.counts).toMatchObject({ referenced: 5, changed: 0, missing: 1 });
    expect(entry(run.sharedArtifacts, "evidence/score.py.txt")).toMatchObject({
      availability: "missing",
      attention: true,
    });
    const scored = await inspectAssessmentEvidence(store, assessment("model-a/shared", "strict").id);
    expect(entry(scored.artifacts, "evidence/case-0.txt")).toMatchObject({
      availability: "changed",
      attention: true,
    });

    const unverified = await inspectRun(store, ref, { verify: false });
    expect(unverified.sharedArtifacts).toMatchObject({ verified: false, attention: 0 });
    expect({ files: files(), counts: store.counts() }).toEqual(before);
  });
});

describe("totals-only evidence", () => {
  test("the manifest and supporting files appear under the run and its assessments", async () => {
    const store = workspace.open();
    const { ref, assessment } = await importInto(
      store,
      copyExample(workspace, "aggregate-only"),
      EXAMPLES["aggregate-only"],
    );

    const run = await inspectRun(store, ref);
    expect(run.artifacts.total).toBe(0);
    expect(names(run.sharedArtifacts)).toEqual(SHARED_TOTALS);
    expect(run.sharedArtifacts.counts.referenced).toBe(3);

    const arm = await inspectRun(store, ref, { armId: "logistic" });
    expect(names(arm.sharedArtifacts)).toEqual(SHARED_TOTALS);

    const report = await inspectAssessmentEvidence(store, assessment("logistic", "locked-eval").id);
    expect(report.artifacts.total).toBe(0);
    expect(names(report.sharedArtifacts)).toEqual(SHARED_TOTALS);
  });

  test("a shared file stored in two versions is a conflict of the run, in show and list alike", async () => {
    const store = workspace.open();
    const first = copyExample(workspace, "aggregate-only");
    const second = join(workspace.directory(), "reassembled");
    cpSync(first, second, { recursive: true });
    writeFileSync(join(second, "evidence/report.txt"), "a corrected report\n");
    editManifest(second, (manifest) => {
      manifest.artifacts[0] = { role: "report", ...listing(second, "evidence/report.txt") };
    });
    const { ref } = await importInto(store, first, EXAMPLES["aggregate-only"]);
    await importInto(store, second, EXAMPLES["aggregate-only"]);

    for (const options of [{}, { armId: "logistic" }]) {
      const report = await inspectRun(store, ref, options);
      const files = report.conflicts.filter((c) => c.kind === "artifact");
      expect(files.map((c) => c.versions.length)).toEqual([2, 2]);
      const selected = files.flatMap((c) => c.versions.filter((v) => v.selected).map((v) => v.id));
      const shared = report.sharedArtifacts.entries.map((e) => e.id);
      expect(selected.filter((id) => shared.some((file) => file === id))).toEqual(selected);
    }
    const report = await inspectRun(store, ref);
    expect(listProject(store).runs.map((r) => r.conflicts)).toEqual([report.conflicts.length]);
  });

  test("another suite or source version with the same execution id adds no files", async () => {
    const store = workspace.open();
    const mine = copyExample(workspace, "aggregate-only");
    const protocol = EXAMPLES["aggregate-only"].protocols["tasting-predictors"];
    if (protocol === undefined) throw new Error("no protocol");
    const declaration: ResultsDeclaration = {
      ...EXAMPLES["aggregate-only"],
      protocols: {
        ...EXAMPLES["aggregate-only"].protocols,
        "tasting-other": { ...protocol, suite: "tasting-other" },
      },
    };
    const variant = (name: string, protocolName?: string) => {
      const directory = join(workspace.directory(), name);
      cpSync(mine, directory, { recursive: true });
      writeFileSync(join(directory, "evidence/report.txt"), `report of ${name}\n`);
      writeFileSync(join(directory, `evidence/${name}.txt`), `${name}\n`);
      editManifest(directory, (manifest) => {
        if (protocolName !== undefined) manifest.protocol.name = protocolName;
        manifest.question = { state: "known", value: `asked by ${name}` };
        manifest.assessments[2].metrics[0].value.value = 82;
        manifest.artifacts[0] = { role: "report", ...listing(directory, "evidence/report.txt") };
        manifest.artifacts.push({ role: "note", ...listing(directory, `evidence/${name}.txt`) });
      });
      return directory;
    };
    const a = await importInto(store, mine, declaration);
    const suite = await importInto(store, variant("elsewhere", "tasting-other"), declaration);
    const later = await importInto(store, variant("later"), declaration);
    expect(suite.ref.key).toEqual(a.ref.key);
    expect(later.ref).toEqual(a.ref);

    const report = await inspectRun(store, a.ref);
    expect(names(report.sharedArtifacts)).toEqual(SHARED_TOTALS);
    expect(report.sharedArtifacts.counts.referenced).toBe(3);

    expect(names((await inspectRun(store, suite.ref)).sharedArtifacts)).toEqual(
      [...SHARED_TOTALS, "evidence/elsewhere.txt"].sort(),
    );
    const chosen = await inspectRun(store, later.ref, {
      select: { [report.identity]: later.runVersion },
    });
    expect(names(chosen.sharedArtifacts)).toEqual([...SHARED_TOTALS, "evidence/later.txt"].sort());
    const scored = await inspectAssessmentEvidence(store, later.assessment("logistic", "locked-eval").id);
    expect(names(scored.sharedArtifacts)).toEqual([...SHARED_TOTALS, "evidence/later.txt"].sort());
    expect(scored.sharedArtifacts.counts.referenced).toBe(4);
  });

  test("a re-scored assessment keeps its basis's run files and lists what it recorded reading", async () => {
    const store = workspace.open();
    const first = copyExample(workspace, "aggregate-only");
    const second = join(workspace.directory(), "rescored");
    cpSync(first, second, { recursive: true });
    // Only a total differs, so the run is the same version and the source is not.
    editManifest(second, (manifest) => {
      manifest.assessments[2].metrics[0].value.value = 82;
    });
    await importInto(store, first, EXAMPLES["aggregate-only"]);
    const b = await importInto(store, second, EXAMPLES["aggregate-only"]);
    const basis = b.assessment("logistic", "locked-eval");

    const notes: AnyRecord = {
      kind: "artifact",
      schemaVersion: 1,
      project: "demo",
      scope: "scorer",
      name: "notes.txt",
      locator: "notes.txt",
      contentDigest: listing(second, "evidence/report.txt").digest as `sha256:${string}`,
      size: listing(second, "evidence/report.txt").size,
      custody: "referenced",
    };
    const attempt: SourceRecord = {
      kind: "source",
      schemaVersion: 1,
      project: "demo",
      system: "invented-tasting",
      sourceId: "assess:invented",
      contentDigest: listing(second, "evidence/report.txt").digest as `sha256:${string}`,
      locator: `assess:${basis.id}`,
      attempt: {
        importedAt: "2026-04-02T00:00:00Z",
        adapter: { name: "invented-tasting", version: "1.0.0" },
        operation: {
          name: "record",
          basis: basis.id,
          decision: "allowed",
          destination: { kind: "local" },
          spend: { state: "not_required" },
          artifacts: [recordId(notes) as RecordId<"artifact">],
        },
      },
    };
    const rescored: AssessmentRecord = {
      ...basis.record,
      label: "again",
      source: recordId(attempt) as RecordId<"source">,
    };
    store.importRecords([attempt, notes, rescored]);

    const report = await inspectAssessmentEvidence(store, recordId(rescored) as RecordId<"assessment">);
    expect(entry(report.sharedArtifacts, "research-results.json")?.contentDigest).toBe(
      listing(second, "research-results.json").digest,
    );
    expect(report.sharedArtifacts.total).toBe(3);
    expect(report.linkedArtifacts.entries).toMatchObject([
      { name: "notes.txt", evidence: "assessment_linked", availability: "missing", attention: true },
    ]);
  });

  test("a restricted store refuses every subject", async () => {
    const store = workspace.open();
    const { ref, assessment, records } = await importInto(store, perCaseDirectory(), EXAMPLES["per-case"]);
    const observation = records.find((r) => r.kind === "observation");
    if (observation === undefined) throw new Error("no observation");
    const id = recordId(observation) as RecordId<"observation">;
    const scored = assessment("model-a/shared", "strict").id;
    store.restrict("invented reason");

    for (const text of [ref.key.runId, scored, id]) {
      expect(() => resolveEvidenceSubject(store, text)).toThrow(ProjectRestrictedError);
    }
    await expect(inspectRun(store, ref)).rejects.toThrow(ProjectRestrictedError);
    await expect(inspectAssessmentEvidence(store, scored)).rejects.toThrow(ProjectRestrictedError);
    await expect(inspectObservation(store, id)).rejects.toThrow(ProjectRestrictedError);
    expect(() => store.listArtifactsFrom("source:sha256:0000")).toThrow(ProjectRestrictedError);
  });
});
