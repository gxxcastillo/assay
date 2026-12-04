import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { SourceFormatError, UnsupportedSourceVersionError } from "@assay/adapter-contract";
import { useWorkspace } from "@assay/testing/workspace";
import { readingStudy, tastingTest } from "../examples/declarations";
import { readResults, resultsMetrics } from "../src/index";
import type { ResultsDeclaration, ResultsIssue } from "../src/index";
import { copyExample, editCases, editManifest, listing, type readManifest, refusal } from "./support";

// Registered before the workspace's cleanup: a reader left blocked on a pipe by a failing test is
// released while the pipe still exists.
const pipes: string[] = [];
afterEach(() => {
  for (const pipe of pipes.splice(0)) releaseReader(pipe);
});
const workspace = useWorkspace("demo");

function releaseReader(pipe: string): void {
  try {
    closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
  } catch {
    // no reader is waiting
  }
}

// A value that stands for private text: it is written into sources and must never come back out. It
// is a legal name, so it reaches the checks that judge names.
const SECRET = "PRIVATE_SENTINEL";

type Loose = ReturnType<typeof readManifest>;
type Edit = (manifest: Loose) => void;

const perCase = (): string => copyExample(workspace, "per-case");
const totals = (): string => copyExample(workspace, "aggregate-only");

async function issuesOf(
  directory: string,
  declaration: ResultsDeclaration,
): Promise<readonly ResultsIssue[]> {
  const error = await refusal(directory, declaration);
  expect(error.message).not.toContain(SECRET);
  expect(JSON.stringify(error.issues)).not.toContain(SECRET);
  return error.issues;
}

describe("the version", () => {
  test("is judged before anything else is looked at, and not repeated", async () => {
    const directory = perCase();
    editManifest(directory, (m) => {
      m.formatVersion = SECRET;
      m.arms = SECRET;
      m.cases = { path: "../nowhere" };
      m[SECRET] = true;
    });

    const error = await readResults(directory, readingStudy).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UnsupportedSourceVersionError);
    expect((error as Error).message).not.toContain(SECRET);
    expect((error as Error).message).toContain("research-results/1");
  });

  test("is required", async () => {
    const directory = perCase();
    editManifest(directory, (m) => delete m.formatVersion);

    await expect(readResults(directory, readingStudy)).rejects.toBeInstanceOf(UnsupportedSourceVersionError);
  });

  test("a manifest that is not JSON is refused without quoting it", async () => {
    const directory = perCase();
    writeFileSync(join(directory, "research-results.json"), `{"formatVersion": ${SECRET}`);

    expect(await issuesOf(directory, readingStudy)).toEqual([{ path: "", code: "invalid_json" }]);
  });
});

describe("the manifest", () => {
  const cases: [string, Edit, ResultsIssue[]][] = [
    [
      "an unknown key",
      (m) => (m.arms[0][SECRET] = SECRET),
      [{ path: "arms[0].<key 4>", code: "unknown_field" }],
    ],
    [
      "a missing field and a wrong type",
      (m) => {
        delete m.question;
        m.assessments[0].expectedCases = SECRET;
      },
      [
        { path: "question", code: "missing_field" },
        { path: "assessments[0].expectedCases", code: "invalid_type" },
      ],
    ],
    [
      "a name that is a sentence",
      (m) => (m.executionId = `${SECRET} said this`),
      [{ path: "executionId", code: "invalid_value" }],
    ],
    [
      "an unknown protocol",
      (m) => (m.protocol.name = SECRET),
      [{ path: "protocol.name", code: "unknown_protocol" }],
    ],
    [
      "an unknown protocol revision",
      (m) => (m.protocol.revision = SECRET),
      [{ path: "protocol.revision", code: "unknown_revision" }],
    ],
    [
      "an unknown metric",
      (m) => (m.assessments[0].metrics[0].name = SECRET),
      [{ path: "assessments[0].metrics[0].name", code: "unknown_metric" }],
    ],
    [
      "a duplicate arm",
      (m) => m.arms.push(structuredClone(m.arms[0])),
      [{ path: "arms[2].armId", code: "duplicate" }],
    ],
    [
      "a duplicate assessment",
      (m) => m.assessments.push(structuredClone(m.assessments[0])),
      [{ path: "assessments[4].scoring", code: "duplicate" }],
    ],
    [
      "a duplicate metric",
      (m) => m.assessments[0].metrics.push(structuredClone(m.assessments[0].metrics[0])),
      [{ path: "assessments[0].metrics[2].name", code: "duplicate" }],
    ],
    [
      "a file listed twice",
      (m) => m.artifacts.push(structuredClone(m.artifacts[0])),
      [{ path: "artifacts[4].path", code: "duplicate" }],
    ],
    [
      "an assessment of an arm that is not listed",
      (m) => (m.assessments[0].armId = SECRET),
      [{ path: "assessments[0].armId", code: "unknown_arm" }],
    ],
    [
      "two scoring rules under one evaluator",
      (m) => (m.assessments[1].evaluator = structuredClone(m.assessments[0].evaluator)),
      [{ path: "assessments[1].evaluator", code: "shared_evaluator" }],
    ],
    [
      "a protocol that does not say whether generic rescoring is permitted",
      (m) => (m.assessments[0].settings.protocol = { folds: SECRET }),
      [{ path: "assessments[0].settings.protocol.generic_rescore", code: "missing_field" }],
    ],
    [
      "a warning code the mapping states itself",
      (m) => (m.warnings[0].code = "no_calls_recorded"),
      [{ path: "warnings[0].code", code: "reserved_code" }],
    ],
  ];

  test.each(cases)("refuses %s", async (_name, edit, expected) => {
    const directory = perCase();
    editManifest(directory, edit);

    expect(await issuesOf(directory, readingStudy)).toEqual(expected);
  });
});

describe("denominators", () => {
  const totalsCases: [string, Edit, ResultsIssue[]][] = [
    [
      "a count above its denominator",
      (m) => (m.assessments[1].metrics[0].value.value = 121),
      [{ path: "assessments[1].metrics[0].denominator", code: "inconsistent_denominator" }],
    ],
    [
      "two metrics that disagree about the denominator they share",
      (m) => (m.assessments[1].metrics[3].denominator = 119),
      [{ path: "assessments[1].metrics[3].denominator", code: "inconsistent_denominator" }],
    ],
    [
      "a value computed over nothing",
      (m) => (m.assessments[1].metrics[1].denominator = 0),
      [{ path: "assessments[1].metrics[1].denominator", code: "inconsistent_denominator" }],
    ],
    [
      "a rate above one",
      (m) => (m.assessments[1].metrics[1].value.value = 1.2),
      [{ path: "assessments[1].metrics[1].value.value", code: "invalid_value" }],
    ],
    [
      "a missing denominator",
      (m) => delete m.assessments[1].metrics[0].denominator,
      [{ path: "assessments[1].metrics[0].denominator", code: "missing_field" }],
    ],
    [
      "an expected number of cases where there are no cases",
      (m) => (m.assessments[0].expectedCases = 120),
      [{ path: "assessments[0].expectedCases", code: "unknown_field" }],
    ],
  ];

  test.each(totalsCases)("refuses %s", async (_name, edit, expected) => {
    const directory = totals();
    editManifest(directory, edit);

    expect(await issuesOf(directory, tastingTest)).toEqual(expected);
  });

  const caseCases: [string, Edit, ResultsIssue[]][] = [
    [
      "a count that disagrees with the case verdicts",
      (m) => (m.assessments[0].metrics[0].value.value = 3),
      [{ path: "assessments[0].metrics[0].value.value", code: "inconsistent_with_cases" }],
    ],
    [
      "a denominator above the expected cases",
      (m) => {
        for (const metric of m.assessments[0].metrics) metric.denominator = 4;
      },
      [
        { path: "assessments[0].metrics[0].denominator", code: "inconsistent_denominator" },
        { path: "assessments[0].metrics[1].denominator", code: "inconsistent_denominator" },
      ],
    ],
    [
      "scoring rules of one arm that expect different numbers of cases",
      (m) => (m.assessments[1].expectedCases = 4),
      [{ path: "assessments[1].expectedCases", code: "inconsistent_denominator" }],
    ],
    [
      "more cases than expected",
      (m) => {
        for (const assessment of m.assessments.slice(0, 2)) {
          assessment.expectedCases = 2;
          assessment.metrics = [];
        }
      },
      [
        { path: "assessments[0].expectedCases", code: "inconsistent_denominator" },
        { path: "assessments[1].expectedCases", code: "inconsistent_denominator" },
      ],
    ],
  ];

  test.each(caseCases)("refuses %s", async (_name, edit, expected) => {
    const directory = perCase();
    editManifest(directory, edit);

    expect(await issuesOf(directory, readingStudy)).toEqual(expected);
  });

  // The first assessment judges three cases of three expected. It states one metric here, so that no
  // other metric sharing the denominator can be what refuses it.
  test.each([999, 2])(
    "refuses a denominator of %d beside an uncomputable value, which the case lines contradict",
    async (denominator) => {
      const directory = perCase();
      editManifest(directory, (m) => {
        m.assessments[0].metrics = [
          { name: "casesExact", value: { state: "uncomputable", reason: "not scored" }, denominator },
        ];
      });

      expect(await issuesOf(directory, readingStudy)).toEqual([
        { path: "assessments[0].metrics[0].denominator", code: "inconsistent_denominator" },
      ]);
    },
  );
});

describe("a criterion no case was judged on", () => {
  const protocol = readingStudy.protocols["reading-study"];
  if (protocol === undefined) throw new Error("the example lost its protocol");
  const asRate: ResultsDeclaration = {
    ...readingStudy,
    protocols: {
      "reading-study": {
        ...protocol,
        metrics: protocol.metrics.map((metric) => ({ ...metric, aggregation: "rate" })),
      },
    },
  };

  type Unjudge = (verdicts: Loose[]) => Loose[];
  const ofStrict = (change: (criterion: Loose) => Loose[]): Unjudge => {
    return (verdicts) =>
      verdicts.map((verdict) =>
        verdict.scoring === "strict" ? { ...verdict, criteria: verdict.criteria.flatMap(change) } : verdict,
      );
  };
  const exactAs = (state: string) =>
    ofStrict((c) => [c.criterion === "exact" ? { criterion: "exact", state } : c]);
  const ways: [string, Unjudge][] = [
    ["every verdict is waiting", exactAs("not_evaluated")],
    ["every verdict is an error", exactAs("error")],
    ["it is inapplicable everywhere", exactAs("inapplicable")],
    ["no verdict names it", ofStrict((c) => (c.criterion === "exact" ? [] : [c]))],
    ["the arm has no verdict under the rule", (verdicts) => verdicts.filter((v) => v.scoring !== "strict")],
  ];

  /** The first assessment (one arm, strict) left with one metric and nothing judged on its criterion. */
  function unjudged(unjudge: Unjudge, value: Loose): string {
    const directory = perCase();
    editCases(directory, (rows) => {
      for (const row of rows) {
        if (row.armId === "model-a/shared") row.verdicts = unjudge(row.verdicts);
      }
    });
    editManifest(directory, (m) => {
      m.assessments[0].metrics = [{ name: "casesExact", value, denominator: 3 }];
    });
    return directory;
  }

  const refused = [
    { path: "assessments[0].metrics[0].value.state", code: "inconsistent_with_cases" as const },
  ];

  test.each(ways)("has no computed count when %s", async (_name, unjudge) => {
    const directory = unjudged(unjudge, { state: "computed", value: 0 });

    expect(await issuesOf(directory, readingStudy)).toEqual(refused);
  });

  test("has no computed rate either", async () => {
    const directory = unjudged(exactAs("not_evaluated"), { state: "computed", value: 0 });
    editManifest(directory, (m) => {
      for (const assessment of m.assessments)
        assessment.metrics.splice(assessment === m.assessments[0] ? 1 : 0);
    });

    expect(await issuesOf(directory, asRate)).toEqual(refused);
  });

  test("is accepted as uncomputable, with its denominator", async () => {
    const directory = unjudged(exactAs("not_evaluated"), { state: "uncomputable", reason: "nothing judged" });

    await expect(readResults(directory, readingStudy)).resolves.toMatchObject({ directory });
  });
});

describe("JSON nested without limit", () => {
  const nested = (depth: number): string => `${'{"a":'.repeat(depth - 1)}{}${"}".repeat(depth - 1)}`;
  const PLACEHOLDER = "NESTED_HERE";

  /** Writes text in place of one value, since a serializer would itself run out of stack on it. */
  function withNested(edit: (manifest: Loose) => void, depth: number): string {
    const directory = perCase();
    editManifest(directory, edit);
    const path = join(directory, "research-results.json");
    writeFileSync(path, readFileSync(path, "utf8").replace(JSON.stringify(PLACEHOLDER), nested(depth)));
    return directory;
  }

  const fields: [string, Edit][] = [
    ["configuration.value", (m) => (m.configuration.value = PLACEHOLDER)],
    ["arms[0].configuration.value", (m) => (m.arms[0].configuration.value = PLACEHOLDER)],
    ["assessments[0].settings.context", (m) => (m.assessments[0].settings.context = PLACEHOLDER)],
    ["assessments[0].settings.protocol", (m) => (m.assessments[0].settings.protocol = PLACEHOLDER)],
  ];

  test.each(fields)("is refused at %s", async (path, edit) => {
    for (const depth of [65, 200_000]) {
      expect(await issuesOf(withNested(edit, depth), readingStudy)).toEqual([{ path, code: "too_deep" }]);
    }
  });

  test("is accepted at the limit", async () => {
    const directory = withNested((m) => (m.configuration.value = PLACEHOLDER), 64);

    await expect(readResults(directory, readingStudy)).resolves.toMatchObject({ directory });
  });
});

describe("case lines", () => {
  const cases: [string, (rows: Loose[]) => void, ResultsIssue][] = [
    [
      "text the format has no field for",
      (rows) => (rows[1].quote = SECRET),
      { path: "cases.line[2].<key 7>", code: "unknown_field" },
    ],
    [
      "an unknown criterion",
      (rows) => (rows[0].verdicts[0].criteria[0].criterion = SECRET),
      { path: "cases.line[1].verdicts[0].criteria[0].criterion", code: "unknown_criterion" },
    ],
    [
      "an unknown scoring rule",
      (rows) => (rows[0].verdicts[0].scoring = SECRET),
      { path: "cases.line[1].verdicts[0].scoring", code: "unknown_scoring" },
    ],
    [
      "a duplicate criterion",
      (rows) => rows[0].verdicts[0].criteria.push(rows[0].verdicts[0].criteria[1]),
      { path: "cases.line[1].verdicts[0].criteria[2].criterion", code: "duplicate" },
    ],
    [
      "evidence that is not a listed file",
      (rows) => (rows[0].evidence = [SECRET]),
      { path: "cases.line[1].evidence[0]", code: "unknown_evidence" },
    ],
    [
      "a failed case without a code",
      (rows) => delete rows[5].errorCode,
      { path: "cases.line[6].errorCode", code: "missing_field" },
    ],
    [
      "a verdict on a case that did not complete",
      (rows) => (rows[5].verdicts = rows[0].verdicts),
      { path: "cases.line[6].verdicts", code: "invalid_value" },
    ],
  ];

  test.each(cases)("refuses %s", async (_name, edit, expected) => {
    const directory = perCase();
    editCases(directory, edit);

    expect(await issuesOf(directory, readingStudy)).toContainEqual(expected);
  });

  test("refuses a case given twice for one arm", async () => {
    const directory = perCase();
    editCases(directory, (rows) => (rows[1].caseId = rows[0].caseId));

    expect(await issuesOf(directory, readingStudy)).toContainEqual({
      path: "cases.line[2].caseId",
      code: "duplicate",
    });
  });

  test("refuses a line that is not JSON without quoting it", async () => {
    const directory = perCase();
    appendFileSync(join(directory, "cases.jsonl"), `${SECRET}\n`);
    editManifest(directory, (m) => (m.cases = listing(directory, "cases.jsonl")));

    expect(await issuesOf(directory, readingStudy)).toEqual([
      { path: "cases.line[7]", code: "invalid_json" },
    ]);
  });

  test("are refused where the project does not allow them, before any listed file is opened", async () => {
    const directory = totals();
    rmSync(join(directory, "evidence"), { recursive: true });
    editManifest(directory, (m) => (m.cases = { path: SECRET, digest: m.artifacts[0].digest, size: 1 }));

    expect(await issuesOf(directory, tastingTest)).toEqual([{ path: "cases", code: "cases_not_allowed" }]);
  });
});

describe("listed files", () => {
  test("that changed are refused, never re-identified", async () => {
    const directory = perCase();
    appendFileSync(join(directory, "evidence", "answers.jsonl"), "\n");
    const sameSize = join(directory, "evidence", "score.py.txt");
    const length = listing(directory, "evidence/score.py.txt").size;
    writeFileSync(sameSize, "x".repeat(length));

    expect(await issuesOf(directory, readingStudy)).toEqual([
      { path: "artifacts[0].size", code: "size_mismatch" },
      { path: "artifacts[2].digest", code: "digest_mismatch" },
    ]);
  });

  // Opening a pipe that nothing writes to would block, so the timeout is the assertion that it does not.
  test.skipIf(process.platform === "win32").each([
    ["evidence/answers.jsonl", "artifacts[0].path"],
    ["cases.jsonl", "cases.path"],
    ["research-results.json", ""],
  ])(
    "that are pipes are refused without waiting for a writer: %s",
    async (name, path) => {
      const directory = perCase();
      const pipe = join(directory, name);
      rmSync(pipe);
      expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
      pipes.push(pipe);

      expect(await issuesOf(directory, readingStudy)).toEqual([
        { path, code: path === "" ? "unsafe_path" : "unreadable_file" },
      ]);
    },
    5000,
  );

  test("that are missing are refused", async () => {
    const directory = perCase();
    rmSync(join(directory, "cases.jsonl"));

    expect(await issuesOf(directory, readingStudy)).toEqual([
      { path: "cases.path", code: "unreadable_file" },
    ]);
  });

  test.each([`../${SECRET}`, `/tmp/${SECRET}`, `evidence/../../${SECRET}`, `./${SECRET}`, `a\\${SECRET}`])(
    "may not be named %s",
    async (path) => {
      const directory = perCase();
      editManifest(directory, (m) => (m.artifacts[0].path = path));

      const issues = await refusal(directory, readingStudy);
      expect(issues.issues).toContainEqual({ path: "artifacts[0].path", code: "unsafe_path" });
      expect(issues.message).not.toContain(SECRET);
    },
  );

  test("may not reach outside the directory through a linked file or a linked directory", async () => {
    const directory = perCase();
    const outside = join(workspace.directory(), SECRET);
    mkdirSync(outside);
    renameSync(join(directory, "cases.jsonl"), join(outside, "cases.jsonl"));
    symlinkSync(join(outside, "cases.jsonl"), join(directory, "cases.jsonl"));
    renameSync(join(directory, "evidence"), join(outside, "evidence"));
    symlinkSync(join(outside, "evidence"), join(directory, "evidence"));

    // The bytes still match what is listed; where they are is what is refused.
    expect(await issuesOf(directory, readingStudy)).toEqual(
      ["artifacts[0]", "artifacts[1]", "artifacts[2]", "artifacts[3]", "cases"].map((file) => ({
        path: `${file}.path`,
        code: "unsafe_path",
      })),
    );
  });

  test("may be reached through a link that stays inside the directory", async () => {
    const directory = perCase();
    renameSync(join(directory, "evidence"), join(directory, "kept"));
    symlinkSync("kept", join(directory, "evidence"));

    await expect(readResults(directory, readingStudy)).resolves.toMatchObject({ directory });
  });

  test("do not include a linked manifest", async () => {
    const directory = perCase();
    const outside = join(workspace.directory(), "research-results.json");
    renameSync(join(directory, "research-results.json"), outside);
    symlinkSync(outside, join(directory, "research-results.json"));

    expect(await issuesOf(directory, readingStudy)).toEqual([{ path: "", code: "unsafe_path" }]);
  });
});

describe("the project's declaration", () => {
  test("a refusal is a source format error, so a caller that handles those handles it", async () => {
    const directory = perCase();
    editManifest(directory, (m) => (m.protocol.name = "other"));

    await expect(readResults(directory, readingStudy)).rejects.toBeInstanceOf(SourceFormatError);
  });

  test("a protocol named like an object member is still unknown", async () => {
    const directory = perCase();
    editManifest(directory, (m) => (m.protocol.name = "constructor"));

    expect(await issuesOf(directory, readingStudy)).toEqual([
      { path: "protocol.name", code: "unknown_protocol" },
    ]);
  });

  test("one that gives a metric name two meanings is the project's error", () => {
    const protocol = readingStudy.protocols["reading-study"];
    if (protocol === undefined) throw new Error("the example lost its protocol");
    const twice: ResultsDeclaration = {
      ...readingStudy,
      protocols: {
        first: protocol,
        second: {
          ...protocol,
          metrics: protocol.metrics.map((metric) => ({ ...metric, direction: "not_directional" })),
        },
      },
    };

    expect(() => resultsMetrics(twice)).toThrow("two different meanings");
  });
});
