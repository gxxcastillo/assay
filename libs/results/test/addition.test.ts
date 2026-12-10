import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { additionArtifactName, additionOfSource, recordId, validateRecord } from "@assay/records";
import type { AnyRecord } from "@assay/records";
import { useWorkspace } from "@assay/testing/workspace";
import { importResults } from "../src/index";
import { EXAMPLES, copyExample, editCases, editManifest, listing, readManifest, refusal } from "./support";
import type { ExampleName } from "./support";

const workspace = useWorkspace("demo");
const importedAt = "2026-04-01T00:00:00Z";

const records = async (directory: string, name: ExampleName): Promise<readonly AnyRecord[]> =>
  (await importResults({ project: "demo", location: directory, importedAt }, EXAMPLES[name])).records;

type OfKind<K extends AnyRecord["kind"]> = Extract<AnyRecord, { readonly kind: K }>;

const ofKind = <K extends AnyRecord["kind"]>(all: readonly AnyRecord[], kind: K): OfKind<K>[] =>
  all.filter((record) => record.kind === kind) as OfKind<K>[];

const ids = (all: readonly AnyRecord[], kind: AnyRecord["kind"]) => ofKind(all, kind).map((r) => recordId(r));

const asAddition = (directory: string, addition: string): void => {
  editManifest(directory, (manifest) => {
    manifest.addition = addition;
  });
};

const list = (directory: string, path: string): void => {
  mkdirSync(dirname(join(directory, path)), { recursive: true });
  writeFileSync(join(directory, path), `invented: ${path}\n`);
  editManifest(directory, (manifest) => {
    manifest.artifacts.push({ role: "judgments", ...listing(directory, path) });
  });
};

describe("an addition to per-case results", () => {
  test("keeps the run, observations and trial outputs, and names its source and own files apart", async () => {
    const base = await records(copyExample(workspace, "per-case"), "per-case");
    const directory = copyExample(workspace, "per-case");
    asAddition(directory, "second-reading");
    list(directory, "evidence/judgments.jsonl");
    const added = await records(directory, "per-case");

    for (const record of added) expect(validateRecord(record)).toMatchObject({ ok: true });
    for (const kind of ["run", "observation", "evaluation", "assessment"] as const) {
      expect(ids(added, kind)).toEqual(ids(base, kind));
    }

    const { executionId } = readManifest(directory);
    const [source] = ofKind(added, "source");
    expect(source?.sourceId).toBe(`research-results-addition:["${executionId}","second-reading"]`);
    expect(additionOfSource(source?.sourceId ?? "", executionId)).toBe("second-reading");
    expect(source?.contentDigest).toBe(listing(directory, "research-results.json").digest as never);

    const own = (path: string) => [additionArtifactName("second-reading", path), path];
    expect(ofKind(added, "artifact").map((a) => [a.name, a.locator])).toEqual([
      own("research-results.json"),
      own("cases.jsonl"),
      ["evidence/answers.jsonl", "evidence/answers.jsonl"],
      ["evidence/readings-by-case.jsonl", "evidence/readings-by-case.jsonl"],
      own("evidence/score.py.txt"),
      own("evidence/export.py.txt"),
      own("evidence/judgments.jsonl"),
    ]);
    expect(ofKind(added, "artifact").every((a) => a.scope === executionId)).toBe(true);
  });

  test("keeps the plain name of a file that any one case names, even a case it gives no verdict", async () => {
    const directory = copyExample(workspace, "per-case");
    asAddition(directory, "second-reading");
    list(directory, "evidence/one-trial.txt");
    editCases(directory, (rows) => {
      rows.at(-1).evidence.push("evidence/one-trial.txt");
    });
    const names = ofKind(await records(directory, "per-case"), "artifact").map((a) => a.name);
    expect(names).toContain("evidence/one-trial.txt");
  });
});

describe("an addition to totals", () => {
  test("keeps the run and names every file as its own", async () => {
    const base = await records(copyExample(workspace, "aggregate-only"), "aggregate-only");
    const directory = copyExample(workspace, "aggregate-only");
    asAddition(directory, "recount");
    const added = await records(directory, "aggregate-only");

    expect(ids(added, "run")).toEqual(ids(base, "run"));
    expect(ids(added, "assessment")).toEqual(ids(base, "assessment"));
    expect(ofKind(added, "observation")).toHaveLength(0);
    const artifacts = ofKind(added, "artifact");
    expect(artifacts.map((a) => a.name)).toEqual(
      artifacts.map((a) => additionArtifactName("recount", a.locator)),
    );
  });
});

describe("separators in execution ids, addition names and paths", () => {
  const mapped = async (executionId: string, addition: string | undefined, path: string) => {
    const directory = copyExample(workspace, "aggregate-only");
    editManifest(directory, (manifest) => {
      manifest.executionId = executionId;
      if (addition !== undefined) manifest.addition = addition;
    });
    list(directory, path);
    const all = await records(directory, "aggregate-only");
    const file = ofKind(all, "artifact").find((a) => a.locator === path);
    return { source: ofKind(all, "source")[0]?.sourceId ?? "", name: file?.name ?? "" };
  };

  test("never make two deliveries, or two files, share a name", async () => {
    const cases = [
      ["run:a", "b", "c"],
      ["run", "a:b", "c"],
      ["run", "a", "b/c"],
      ["run", "a/b", "c"],
      ["run", "a", 'b","c'],
      // Valid paths of results that are no addition, spelled like an addition's names.
      ["run", undefined, 'research-results-addition:["a","c"]'],
      ["run", undefined, "research-results-addition:/a/c"],
      // An execution id spelled like an addition's source id, as far as the characters of a name allow.
      ["research-results-addition:run", undefined, "c"],
    ] as const;
    const found = [];
    for (const [executionId, addition, path] of cases) found.push(await mapped(executionId, addition, path));

    expect(new Set(found.map((f) => f.name)).size).toBe(5 + 3);
    expect(new Set(found.slice(0, 5).map((f) => f.source)).size).toBe(4);
    expect(found.slice(5).every((f) => f.source.startsWith("research-results:"))).toBe(true);
    expect(found.slice(0, 5).every((f) => f.source.startsWith("research-results-addition:"))).toBe(true);
  });
});

describe("a refused addition", () => {
  test.each([
    [7, "invalid_type"],
    [null, "invalid_type"],
    [["private-text"], "invalid_type"],
    ["", "invalid_value"],
    ["private text", "invalid_value"],
    ['private-text","x', "invalid_value"],
    ["/private-text", "invalid_value"],
    [`private-text${"x".repeat(200)}`, "invalid_value"],
  ])("names the field and quotes nothing for the name %p", async (addition, code) => {
    const directory = copyExample(workspace, "per-case");
    editManifest(directory, (manifest) => {
      manifest.addition = addition;
    });
    const { issues, message } = await refusal(directory, EXAMPLES["per-case"]);
    expect(issues).toEqual([{ path: "addition", code } as never]);
    expect(message).not.toContain("private");
  });

  test.each([undefined, "second-reading"])(
    "includes a listed path among the names of additions' files (addition: %p)",
    async (addition) => {
      const directory = copyExample(workspace, "per-case");
      if (addition !== undefined) asAddition(directory, addition);
      editManifest(directory, (manifest) => {
        manifest.artifacts[0].path = additionArtifactName("private-text", "evidence/answers.jsonl");
      });
      const { issues, message } = await refusal(directory, EXAMPLES["per-case"]);
      expect(issues).toEqual([{ path: "artifacts[0].path", code: "unsafe_path" }]);
      expect(message).not.toContain("private-text");
    },
  );
});
