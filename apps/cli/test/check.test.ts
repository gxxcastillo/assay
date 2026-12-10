import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, test } from "bun:test";
import { useCli } from "./support/harness";
import type { Result, TestProject } from "./support/harness";

// `assay check`: a research manifest against the format version and schema, with no project, adapter
// or store. It says what it did not check and repeats nothing the manifest holds.

const cli = useCli();

const EXAMPLE = join(import.meta.dir, "../../../libs/results/examples/per-case");
const PENDING = [
  "manifest_consistency",
  "protocol_acceptance",
  "case_consistency",
  "referenced_file_verification",
];

// biome-ignore lint/suspicious/noExplicitAny: tests write sources the types would refuse
type Loose = any;

/** A directory with no configuration above it, and a copy of the invented example under `study`. */
function study(edit: (manifest: Loose) => void = () => {}) {
  const project = cli.create();
  const cwd = project.directory();
  const directory = join(cwd, "study");
  cpSync(EXAMPLE, directory, { recursive: true });
  const manifest = join(directory, "research-results.json");
  const value = JSON.parse(readFileSync(manifest, "utf8"));
  edit(value);
  writeFileSync(manifest, JSON.stringify(value));
  const check = (args: readonly string[], env: Record<string, string> = {}): Promise<Result> =>
    project.cli(["check", ...args], { cwd, env });
  return { project, cwd, directory, manifest, check };
}

/** Every entry below a directory, with the bytes of each file. */
const snapshot = (directory: string): string[] =>
  (readdirSync(directory, { recursive: true }) as string[]).sort().map((entry) => {
    const path = join(directory, entry);
    return statSync(path).isFile() ? `${entry} ${readFileSync(path).toString("base64")}` : `${entry}/`;
  });

const noStore = (project: TestProject): void => {
  expect(existsSync(project.storePath)).toBe(false);
  expect(readdirSync(project.home)).toEqual([]);
  expect(existsSync(project.xdg)).toBe(false);
};

interface Failure {
  readonly error: {
    readonly code: number;
    readonly message: string;
    readonly issues: readonly { readonly path: string; readonly code: string }[];
  };
}
const failure = (result: Result): Failure["error"] => (JSON.parse(result.stderr) as Failure).error;

describe("a structurally valid manifest", () => {
  test("passes by relative directory or manifest path, naming what is still to be checked", async () => {
    const { project, directory, cwd, manifest, check } = study((m) => {
      m.protocol.name = "not-yet-declared";
      m.executionId = "private-execution";
    });
    const before = snapshot(directory);

    for (const location of ["study", relative(cwd, manifest)]) {
      const text = await check([location]);
      expect(text.code).toBe(0);
      expect(text.stderr).toBe("");
      expect(text.stdout).toContain("manifest schema check passed (research-results/1)");
      expect(text.stdout).toContain("only the manifest's format version and schema were checked");
      for (const pending of PENDING) expect(text.stdout).toContain(pending);
      expect(text.stdout).toContain("valid arm references");
      expect(text.stdout).toContain("unique, contained evidence paths");
      expect(text.stdout).not.toContain("not-yet-declared");
      expect(text.stdout).not.toContain("private-execution");

      const json = await check([location, "--json"]);
      expect(json.code).toBe(0);
      expect(json.json<unknown>()).toEqual({
        scope: "manifest_schema",
        formatVersion: "research-results/1",
        pending: PENDING,
      });
    }
    expect(snapshot(directory)).toEqual(before);
    noStore(project);
  });

  test("passes whatever project configuration and store the environment names", async () => {
    const { project, directory, cwd, check } = study();
    const config = join(cwd, "broken.json");
    writeFileSync(config, "{ not json");
    const before = snapshot(directory);

    // A store that could be created, and one that could not: neither is touched.
    for (const store of [join(cwd, "elsewhere", "store.sqlite"), join(config, "store.sqlite")]) {
      const result = await check(["study"], { ASSAY_CONFIG: config, ASSAY_STORE: store });
      expect(result.code).toBe(0);
      expect(existsSync(store)).toBe(false);
    }
    expect(existsSync(join(cwd, "elsewhere"))).toBe(false);
    expect(snapshot(directory)).toEqual(before);
    noStore(project);
  });

  test("passes with a broken arm reference and absent evidence", async () => {
    const { directory, check } = study((m) => (m.assessments[0].armId = "no-such-arm"));
    rmSync(join(directory, "evidence"), { recursive: true });
    rmSync(join(directory, "cases.jsonl"));

    const result = await check(["study", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json<{ pending: string[] }>().pending).toEqual(PENDING);
  });
});

describe("a refused manifest", () => {
  test("exits 5 with every issue in JSON and a count of the rest in text", async () => {
    let expected = 0;
    const { project, check } = study((m) => {
      for (const assessment of m.assessments) {
        assessment.metrics = [...assessment.metrics, ...structuredClone(assessment.metrics)];
        for (const metric of assessment.metrics) metric.denominator = "privateMetricName";
        expected += assessment.metrics.length;
      }
    });
    expect(expected).toBeGreaterThan(10);

    const json = await check(["study", "--json"]);
    expect(json.code).toBe(5);
    expect(json.stdout).toBe("");
    const error = failure(json);
    expect(error.code).toBe(5);
    expect(error.issues).toHaveLength(expected);
    expect(error.issues[0]).toEqual({ path: "assessments[0].metrics[0].denominator", code: "invalid_type" });
    expect(json.stderr).not.toContain("privateMetricName");

    const text = await check(["study"]);
    expect(text.code).toBe(5);
    expect(text.stderr).toContain("assessments[0].metrics[0].denominator: invalid_type");
    expect(text.stderr).toContain(`and ${expected - 10} more`);
    expect(text.stderr).toContain("--json for every issue");
    expect(text.stderr).not.toContain("privateMetricName");
    noStore(project);
  });

  test("names neither an unknown key nor what the parser saw", async () => {
    const { manifest, check } = study((m) => (m.privateKey = "private-value"));
    for (const args of [["study"], ["study", "--json"]]) {
      const result = await check(args);
      expect(result.code).toBe(5);
      expect(result.stderr).toContain("<key ");
      expect(result.stderr).toContain("unknown_field");
      expect(result.stderr).not.toContain("private");
      expect(result.stderr).not.toContain("--json for every issue");
    }

    writeFileSync(manifest, '{"formatVersion": private-excerpt');
    for (const args of [["study"], ["study", "--json"]]) {
      const result = await check(args);
      expect(result.code).toBe(5);
      expect(result.stderr).toContain("invalid_json");
      expect(result.stderr).not.toContain("private");
    }
  });

  test("states only the supported version when the version is not that one", async () => {
    const { manifest, check } = study();
    for (const source of ['{"formatVersion":"private-version/9","arms":1}', '{"arms":1}', '["private"]']) {
      writeFileSync(manifest, source);
      const json = await check(["study", "--json"]);
      expect(json.code).toBe(5);
      expect(failure(json).issues).toEqual([{ path: "formatVersion", code: "unsupported_version" }]);
      const text = await check(["study"]);
      expect(text.code).toBe(5);
      for (const output of [json.stderr, text.stderr]) {
        expect(output).toContain("research-results/1");
        expect(output).not.toContain("private");
      }
    }
  });

  test("says which file it needs when the location holds none", async () => {
    const { directory, manifest, check } = study((m) => (m.privateKey = "private-value"));
    const hint = "check needs research-results.json or the directory holding it, and permission to access it";
    renameSync(manifest, join(directory, "private-name.json"));

    for (const location of ["study", "study/private-name.json"]) {
      const text = await check([location]);
      expect(text.code).toBe(5);
      expect(text.stderr).toContain("(manifest): unreadable_file");
      expect(text.stderr).toContain(hint);
      expect(text.stderr).not.toContain("private-value");
      const json = await check([location, "--json"]);
      expect(json.code).toBe(5);
      expect(JSON.parse(json.stderr).error.hint).toBe(hint);
      expect(json.stderr).not.toContain("private-value");
    }

    // A manifest that is there and refused needs no such hint.
    writeFileSync(manifest, "{");
    expect((await check(["study"])).stderr).not.toContain(hint);
  });

  test("is a source error when it is missing, not a file, or a link", async () => {
    const { directory, manifest, check } = study();
    const expects = async (location: string, code: string): Promise<void> => {
      const result = await check([location, "--json"]);
      expect(result.code).toBe(5);
      expect(failure(result).issues).toEqual([{ path: "", code }]);
    };

    await expects("absent", "unreadable_file");
    await expects("study/cases.jsonl", "unreadable_file");
    renameSync(manifest, join(directory, "real.json"));
    await expects("study", "unreadable_file");
    symlinkSync(join(directory, "real.json"), manifest);
    await expects("study", "unsafe_path");
    await expects("study/research-results.json", "unsafe_path");
    rmSync(manifest);
    mkdirSync(manifest);
    await expects("study", "unsafe_path");
  });
});

describe("the command line", () => {
  test("refuses an empty location rather than checking the working directory", async () => {
    const { project, directory } = study();
    for (const args of [[""], ["", "--json"]]) {
      const result = await project.cli(["check", ...args], { cwd: directory });
      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("check needs a non-empty path");
    }
    noStore(project);
  });

  test("lists the command, and takes no project option", async () => {
    const { check, project } = study();
    expect((await project.cli(["--help"])).stdout).toContain("assay check <directory-or-manifest>");
    expect((await check(["--help"])).code).toBe(0);

    for (const flag of [
      ["--config", "x"],
      ["--store", "x"],
      ["--reason", "x"],
    ]) {
      const result = await check(["study", ...flag]);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`check does not take ${flag[0]}`);
    }
    expect((await check([])).code).toBe(2);
    expect((await check(["study", "study"])).code).toBe(2);
    noStore(project);
  });
});
