import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { IncompatibleContractError, InvalidAdapterError, SourceFormatError } from "@assay/adapter-contract";
import type { Adapter, ImportRequest } from "@assay/adapter-contract";
import { listProject } from "@assay/inspect";
import { openExistingStore, StoreLocationError, UnsupportedStoreVersionError } from "@assay/store";
import { ImportRejectedError } from "@assay/store";
import type { ImportIssueCode } from "@assay/store";
import { alterSource, copySource, legacyRun, multiArmLiveRun, referenceAdapter } from "@assay/testing";
import {
  RecordingConfigError,
  describeRecordingFailure,
  recordEvidence,
  recordingRequested,
} from "../src/index";
import { PROJECT, useScratch, withImport } from "./support";

const scratch = useScratch();
const NOW = "2031-01-02T03:04:05.000Z";

const countsIn = (path: string): unknown => {
  const store = openExistingStore({ project: PROJECT, path });
  if (store === undefined) throw new Error(`no store at ${path}`);
  try {
    return listProject(store).counts;
  } finally {
    store.close();
  }
};

/** Whether this process holds the file open now, as `lsof` sees it; undefined where `lsof` cannot say. */
function holdsOpen(path: string): boolean | undefined {
  const listed = Bun.spawnSync(["lsof", "-p", String(process.pid), "-Fn"]);
  if (listed.exitCode !== 0) return undefined;
  const real = realpathSync(path);
  return listed.stdout
    .toString()
    .split("\n")
    .some((line) => line === `n${real}`);
}

describe("recording a source", () => {
  test("stores the records and reports the counts `assay import` prints", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    const result = await recordEvidence(referenceAdapter, built.location, {
      project: PROJECT,
      env: project.env,
      cwd: project.dir,
      importedAt: NOW,
    });
    expect(result).toMatchObject({
      project: PROJECT,
      store: project.defaultStore(),
      location: built.location,
      adapter: { name: referenceAdapter.name, version: referenceAdapter.version },
      stored: 95,
      unchanged: 0,
      conflicts: 0,
      total: 95,
      noop: false,
    });
    expect(result.byKind.find((k) => k.kind === "observation")).toEqual({
      kind: "observation",
      stored: 30,
      unchanged: 0,
      conflicts: 0,
    });
    expect(result.sourceVersion).toBe(referenceAdapter.sourceVersions[0] as string);
    expect(holdsOpen(project.defaultStore())).not.toBe(true);
    expect(countsIn(project.defaultStore())).toMatchObject({
      observation: { identities: 30, versions: 30, conflicts: 0 },
    });
  });

  test("recording the same source again stores nothing", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    const options = { project: PROJECT, env: project.env, cwd: project.dir };
    await recordEvidence(referenceAdapter, built.location, options);
    const before = countsIn(project.defaultStore());
    const again = await recordEvidence(referenceAdapter, built.location, options);
    expect(again).toMatchObject({ stored: 0, unchanged: 95, conflicts: 0, noop: true });
    expect(countsIn(project.defaultStore())).toEqual(before);
  });

  test("a legacy source records too, with its own source version", async () => {
    const project = scratch.create();
    const built = legacyRun(project.runs);
    const result = await recordEvidence(referenceAdapter, built.location, {
      project: PROJECT,
      env: project.env,
      cwd: project.dir,
    });
    expect(result.stored).toBeGreaterThan(0);
    expect(result.sourceVersion).toBe(referenceAdapter.sourceVersions[1] as string);
  });

  test("a changed copy of what is stored is reported as conflicts, not thrown, and both versions stay", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    const options = { project: PROJECT, env: project.env, cwd: project.dir };
    await recordEvidence(referenceAdapter, built.location, options);
    const altered = copySource(built.location, join(project.dir, "altered"));
    alterSource(altered);
    const result = await recordEvidence(referenceAdapter, altered, options);
    expect(result).toMatchObject({ stored: 0, unchanged: 91, conflicts: 4, noop: false });
    expect(result.conflictList.map((c) => c.kind).sort()).toEqual([
      "assessment",
      "evaluation",
      "observation",
      "source",
    ]);
    expect(result.conflictList.find((c) => c.kind === "observation")?.label).toContain("A0-base / sc-01 / 0");
  });

  test("hands the adapter the project, the location as given and the import time", async () => {
    const project = scratch.create();
    const seen: ImportRequest[] = [];
    const spy: Adapter = {
      ...referenceAdapter,
      import: (request) => {
        seen.push(request);
        return referenceAdapter.import(request);
      },
    };
    const built = multiArmLiveRun(project.runs);
    await recordEvidence(spy, built.location, {
      project: PROJECT,
      env: project.env,
      cwd: project.dir,
      importedAt: NOW,
    });
    expect(seen).toEqual([{ project: PROJECT, location: built.location, importedAt: NOW }]);
  });
});

describe("what is refused, and what is left behind", () => {
  const options = (project: ReturnType<typeof scratch.create>) => ({
    project: PROJECT,
    env: project.env,
    cwd: project.dir,
  });

  type Output = { records: unknown[]; sourceVersion: string };
  const rejections: [string, (output: Output) => unknown, ImportIssueCode][] = [
    [
      "a record that is not valid",
      (o) => ({ ...o, records: [...o.records, { kind: "observation" }] }),
      "invalid_record",
    ],
    [
      "no source record, so the references to it do not resolve",
      (o) => ({ ...o, records: o.records.filter((r) => (r as { kind: string }).kind !== "source") }),
      "missing_reference",
    ],
  ];

  for (const [name, change, code] of rejections) {
    test(`${name} is an ImportRejectedError from the store; nothing is stored and the store is closed`, async () => {
      const project = scratch.create();
      const built = multiArmLiveRun(project.runs);
      const adapter = withImport(referenceAdapter, (o) => change(o as Output));
      const failure = await recordEvidence(adapter, built.location, options(project)).catch(
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(ImportRejectedError);
      expect((failure as ImportRejectedError).issues.map((i) => i.code)).toContain(code);
      // As with `assay import`, the store was opened for the batch: it exists, empty, and is closed.
      expect(countsIn(project.defaultStore())).toMatchObject({
        observation: { versions: 0 },
        source: { versions: 0 },
      });
      expect(holdsOpen(project.defaultStore())).not.toBe(true);
    });
  }

  test("nothing is judged beyond the store's own validation: what `assay import` takes is taken", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    // The source version is reported as the adapter gave it, whatever it is; `assay import` prints it, no more.
    const adapter = withImport(referenceAdapter, (o) => ({ ...(o as Output), sourceVersion: "99" }));
    const result = await recordEvidence(adapter, built.location, options(project));
    expect(result).toMatchObject({ stored: 95, sourceVersion: "99" });
  });

  test("a rejected batch leaves what is already stored as it was", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    await recordEvidence(referenceAdapter, built.location, options(project));
    const before = countsIn(project.defaultStore());
    const other = copySource(built.location, join(project.dir, "other"));
    const adapter = withImport(referenceAdapter, (o) => ({
      ...(o as Output),
      records: [...(o as Output).records, { kind: "observation" }],
    }));
    await expect(recordEvidence(adapter, other, options(project))).rejects.toBeInstanceOf(
      ImportRejectedError,
    );
    expect(countsIn(project.defaultStore())).toEqual(before);
  });

  test("the adapter's own error is thrown as it is, and no store is created", async () => {
    const project = scratch.create();
    const failure = new SourceFormatError("somewhere", "a made-up fault");
    const adapter: Adapter = {
      ...referenceAdapter,
      import: () => {
        throw failure;
      },
    };
    await expect(recordEvidence(adapter, "somewhere", options(project))).rejects.toBe(failure);
    expect(existsSync(join(project.dir, "xdg"))).toBe(false);

    // The reference adapter's own refusal of a directory that is not a run, the same way.
    const empty = join(project.dir, "not-a-run");
    mkdirSync(empty);
    await expect(recordEvidence(referenceAdapter, empty, options(project))).rejects.toBeInstanceOf(
      SourceFormatError,
    );
    expect(existsSync(join(project.dir, "xdg"))).toBe(false);
  });

  test("an adapter that breaks the contract is refused before anything is read or created", async () => {
    const project = scratch.create();
    let called = false;
    const old = {
      ...referenceAdapter,
      contractVersion: 0,
      import: () => {
        called = true;
        return referenceAdapter.import({ project: PROJECT, location: "x", importedAt: NOW });
      },
    } as unknown as Adapter;
    await expect(recordEvidence(old, "x", options(project))).rejects.toBeInstanceOf(
      IncompatibleContractError,
    );
    const broken = { ...referenceAdapter, sourceVersions: [] } as unknown as Adapter;
    await expect(recordEvidence(broken, "x", options(project))).rejects.toBeInstanceOf(InvalidAdapterError);
    expect(called).toBe(false);
    expect(existsSync(join(project.dir, "xdg"))).toBe(false);
  });

  test("a batch the store refuses is an ImportRejectedError, nothing is stored, and the store is closed", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    // Records of another project: valid in themselves, refused by the store of this one.
    const foreign: Adapter = {
      ...referenceAdapter,
      import: (request) => referenceAdapter.import({ ...request, project: "elsewhere" }),
    };
    const failure = await recordEvidence(foreign, built.location, options(project)).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(ImportRejectedError);
    expect((failure as ImportRejectedError).issues.map((i) => i.code)).toContain("wrong_project");
    // The store was opened, so it exists, empty, and it was closed again.
    expect(existsSync(project.defaultStore())).toBe(true);
    expect(holdsOpen(project.defaultStore())).not.toBe(true);
    expect(countsIn(project.defaultStore())).toMatchObject({ observation: { versions: 0 } });
    // And it is usable straight away.
    expect(await recordEvidence(referenceAdapter, built.location, options(project))).toMatchObject({
      stored: 95,
    });
  });

  test("the control: a store that is open is seen as open, so the closed checks above can fail", async () => {
    const project = scratch.create();
    const open = scratch.workspace.open(join(project.dir, "control.sqlite"));
    const seen = holdsOpen(open.path);
    open.close();
    if (seen === undefined) return; // no `lsof` here: the checks above cannot fail, and say nothing
    expect(seen).toBe(true);
    expect(holdsOpen(open.path)).toBe(false);
  });

  test("a store written by a newer Assay is refused with its own error, and left as it was", async () => {
    const project = scratch.create();
    const path = join(project.dir, "newer.sqlite");
    scratch.workspace.open(path).close();
    const raw = new Database(path);
    raw.run("PRAGMA user_version = 99");
    raw.close();
    const built = multiArmLiveRun(project.runs);
    await expect(
      recordEvidence(referenceAdapter, built.location, { ...options(project), store: path }),
    ).rejects.toBeInstanceOf(UnsupportedStoreVersionError);
    const after = new Database(path, { readonly: true });
    expect((after.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(99);
    after.close();
  });

  test("a default location that cannot be worked out is a StoreLocationError, and nothing is created", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    await expect(
      recordEvidence(referenceAdapter, built.location, { project: PROJECT, env: {}, cwd: project.dir }),
    ).rejects.toBeInstanceOf(StoreLocationError);
  });
});

describe("which store", () => {
  test("the store option wins over ASSAY_STORE, which wins over the default location", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    const named = join(project.dir, "stores", "named.sqlite");
    const fromEnv = join(project.dir, "stores", "from-env.sqlite");
    const env = { ...project.env, ASSAY_STORE: fromEnv };
    const base = { project: PROJECT, cwd: project.dir };

    const first = await recordEvidence(referenceAdapter, built.location, { ...base, env, store: named });
    expect(first.store).toBe(named);
    expect(existsSync(named)).toBe(true);
    expect(existsSync(fromEnv)).toBe(false);
    expect(existsSync(project.defaultStore())).toBe(false);

    const second = await recordEvidence(referenceAdapter, built.location, { ...base, env });
    expect(second.store).toBe(fromEnv);
    expect(second.stored).toBe(95);
    expect(existsSync(project.defaultStore())).toBe(false);

    const third = await recordEvidence(referenceAdapter, built.location, { ...base, env: project.env });
    expect(third.store).toBe(project.defaultStore());
    expect(third.stored).toBe(95);
  });

  test("a blank ASSAY_STORE names nothing, and relative store paths are relative to cwd", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    const base = { project: PROJECT, cwd: project.dir };
    const blank = await recordEvidence(referenceAdapter, built.location, {
      ...base,
      env: { ...project.env, ASSAY_STORE: "  " },
    });
    expect(blank.store).toBe(project.defaultStore());

    const relative = await recordEvidence(referenceAdapter, built.location, {
      ...base,
      env: { ...project.env, ASSAY_STORE: "rel/env.sqlite" },
    });
    expect(relative.store).toBe(join(project.dir, "rel", "env.sqlite"));
    const option = await recordEvidence(referenceAdapter, built.location, {
      ...base,
      env: project.env,
      store: "rel/option.sqlite",
    });
    expect(option.store).toBe(join(project.dir, "rel", "option.sqlite"));
  });

  test("an empty or blank store option names nothing, as an empty ASSAY_STORE does", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    const base = { project: PROJECT, cwd: project.dir };
    for (const store of ["", "  "]) {
      const result = await recordEvidence(referenceAdapter, built.location, {
        ...base,
        env: project.env,
        store,
      });
      expect(result.store).toBe(project.defaultStore());
    }
    const fromEnv = join(project.dir, "from-env.sqlite");
    const result = await recordEvidence(referenceAdapter, built.location, {
      ...base,
      env: { ...project.env, ASSAY_STORE: fromEnv },
      store: "",
    });
    expect(result.store).toBe(fromEnv);
  });

  test("the default location is private to the project id", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    const result = await recordEvidence(referenceAdapter, built.location, {
      project: "another-project",
      env: project.env,
      cwd: project.dir,
    });
    expect(result.store).toBe(project.defaultStore("another-project"));
  });
});

describe("which project", () => {
  test("is read from assay.config.json found by walking up from cwd", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    project.writeConfig(project.dir, "walked");
    const deep = join(project.dir, "a", "b", "c");
    mkdirSync(deep, { recursive: true });
    const result = await recordEvidence(referenceAdapter, built.location, { env: project.env, cwd: deep });
    expect(result.project).toBe("walked");
    expect(result.store).toBe(project.defaultStore("walked"));
    // The nearest one wins.
    project.writeConfig(join(project.dir, "a"), "nearer");
    const nearer = await recordEvidence(referenceAdapter, built.location, { env: project.env, cwd: deep });
    expect(nearer.project).toBe("nearer");
  });

  test("the config option wins over ASSAY_CONFIG, which wins over discovery; relative paths are relative to cwd", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    project.writeConfig(project.dir, "discovered");
    project.writeConfig(join(project.dir, "other"), "from-env", "env.json");
    project.writeConfig(join(project.dir, "other"), "from-option", "option.json");
    const base = { cwd: project.dir };

    const discovered = await recordEvidence(referenceAdapter, built.location, { ...base, env: project.env });
    expect(discovered.project).toBe("discovered");
    const fromEnv = await recordEvidence(referenceAdapter, built.location, {
      ...base,
      env: { ...project.env, ASSAY_CONFIG: "other/env.json" },
    });
    expect(fromEnv.project).toBe("from-env");
    const fromOption = await recordEvidence(referenceAdapter, built.location, {
      ...base,
      env: { ...project.env, ASSAY_CONFIG: "other/env.json" },
      config: "other/option.json",
    });
    expect(fromOption.project).toBe("from-option");
  });

  test("an explicit project is used without reading any configuration; the adapter module a configuration names is never loaded", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    writeFileSync(join(project.dir, "assay.config.json"), "this is not json");
    const explicit = await recordEvidence(referenceAdapter, built.location, {
      project: "explicit",
      env: project.env,
      cwd: project.dir,
    });
    expect(explicit.project).toBe("explicit");

    // The configuration names a module that is not there; only the project id is taken from it.
    project.writeConfig(project.dir, "from-config");
    const configured = await recordEvidence(referenceAdapter, built.location, {
      env: project.env,
      cwd: project.dir,
    });
    expect(configured.project).toBe("from-config");
  });

  test("an empty or blank config option names nothing, as an empty ASSAY_CONFIG does", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    project.writeConfig(project.dir, "discovered");
    project.writeConfig(join(project.dir, "other"), "from-env", "env.json");
    for (const config of ["", "  "]) {
      const result = await recordEvidence(referenceAdapter, built.location, {
        env: project.env,
        cwd: project.dir,
        config,
      });
      expect(result.project).toBe("discovered");
    }
    const result = await recordEvidence(referenceAdapter, built.location, {
      env: { ...project.env, ASSAY_CONFIG: "other/env.json" },
      cwd: project.dir,
      config: "",
    });
    expect(result.project).toBe("from-env");
  });

  test("an explicit project id is held to the rule a configured one is, before anything is read or created", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    let called = false;
    const adapter: Adapter = {
      ...referenceAdapter,
      import: (request) => {
        called = true;
        return referenceAdapter.import(request);
      },
    };
    for (const bad of ["", "has space", "../escape", "a/b", "UPPER case"]) {
      const failure = await recordEvidence(adapter, built.location, {
        project: bad,
        env: project.env,
        cwd: project.dir,
      }).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(RecordingConfigError);
      expect((failure as Error).message).toContain("project id");
    }
    expect(called).toBe(false);
    expect(existsSync(join(project.dir, "xdg"))).toBe(false);
  });

  test("a candidate configuration that cannot be examined is a RecordingConfigError naming it, not a bare error", async () => {
    if (process.getuid?.() === 0) return; // root can look into anything
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    project.writeConfig(project.dir, "above");
    const locked = join(project.dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const failure = await recordEvidence(referenceAdapter, built.location, {
        env: project.env,
        cwd: locked,
      }).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(RecordingConfigError);
      expect((failure as Error).message).toContain(join(locked, "assay.config.json"));
      expect(describeRecordingFailure(failure)).toContain(join(locked, "assay.config.json"));
    } finally {
      chmodSync(locked, 0o700);
    }
    expect(existsSync(join(project.dir, "xdg"))).toBe(false);
  });

  test("a directory or a missing parent where a configuration might be is skipped, not an error", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    project.writeConfig(project.dir, "above");
    // `assay.config.json` as a directory is not a configuration; a file where a directory should be is no place to look.
    mkdirSync(join(project.dir, "sub", "assay.config.json"), { recursive: true });
    writeFileSync(join(project.dir, "plain"), "not a directory");
    for (const cwd of [join(project.dir, "sub"), join(project.dir, "plain", "below")]) {
      const result = await recordEvidence(referenceAdapter, built.location, { env: project.env, cwd });
      expect(result.project).toBe("above");
    }
  });

  test("a missing, unreadable or invalid configuration is a RecordingConfigError and creates nothing", async () => {
    const project = scratch.create();
    const built = multiArmLiveRun(project.runs);
    const base = { env: project.env, cwd: project.dir };
    const fails = (extra: object = {}) =>
      recordEvidence(referenceAdapter, built.location, { ...base, ...extra }).catch((e: unknown) => e);

    expect(await fails()).toBeInstanceOf(RecordingConfigError);
    expect(((await fails()) as Error).message).toContain("no project configuration found");
    expect(await fails({ config: "missing.json" })).toBeInstanceOf(RecordingConfigError);
    expect(
      ((await fails({ env: { ...project.env, ASSAY_CONFIG: "gone.json" } })) as Error).message,
    ).toContain("named by ASSAY_CONFIG");
    writeFileSync(join(project.dir, "broken.json"), "{");
    expect(((await fails({ config: "broken.json" })) as Error).message).toContain("cannot read");
    writeFileSync(join(project.dir, "invalid.json"), JSON.stringify({ version: 1, project: "demo" }));
    expect(await fails({ config: "invalid.json" })).toBeInstanceOf(RecordingConfigError);
    expect(existsSync(join(project.dir, "xdg"))).toBe(false);
  });
});

describe("recordingRequested", () => {
  const cases: [boolean | undefined, Record<string, string | undefined>, boolean][] = [
    [true, {}, true],
    [true, { ASSAY_STORE: "/some/store.sqlite" }, true],
    [false, { ASSAY_STORE: "/some/store.sqlite" }, true],
    [undefined, { ASSAY_STORE: "relative/store.sqlite" }, true],
    [false, {}, false],
    [undefined, {}, false],
    [false, { ASSAY_STORE: "" }, false],
    [false, { ASSAY_STORE: "   " }, false],
    [false, { ASSAY_STORE: undefined }, false],
    [false, { ASSAY_CONFIG: "/some/assay.config.json" }, false],
    [undefined, { ASSAY_CONFIG: "/some/assay.config.json", XDG_DATA_HOME: "/data" }, false],
    [true, { ASSAY_STORE: "" }, true],
  ];
  for (const [flag, env, expected] of cases) {
    test(`flag ${String(flag)} with ${JSON.stringify(env)} is ${expected}`, () => {
      expect(recordingRequested(flag, env)).toBe(expected);
    });
  }
});
