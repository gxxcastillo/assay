import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  NotAStoreError,
  ProjectRestrictedError,
  StoreBusyError,
  StoreLocationError,
  StoreNeedsUpgradeError,
  StoreProjectMismatchError,
  UnsupportedStoreVersionError,
  assertOutsideRepositories,
  openExistingStore,
  openStore,
  resolveStorePath,
} from "../src/index";
import { unit } from "./fixtures";
import { useWorkspace } from "./helpers";

const workspace = useWorkspace();
const REPOSITORY_ROOT = resolve(import.meta.dir, "../../..");
const mode = (path: string): number => statSync(path).mode & 0o777;

describe("store version", () => {
  test("refuses a store written by a newer version and leaves it untouched", () => {
    const path = join(workspace.directory(), "store.sqlite");
    workspace.open(path).close();
    const raw = new Database(path);
    raw.run("PRAGMA user_version = 99");
    raw.close();

    let caught: unknown;
    try {
      openStore({ project: "demo", path });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(UnsupportedStoreVersionError);
    expect((caught as UnsupportedStoreVersionError).found).toBe(99);
    expect((caught as Error).message).toContain("newer Assay");

    const after = new Database(path);
    const row = after.query("PRAGMA user_version").get() as { user_version: number };
    after.close();
    expect(row.user_version).toBe(99);
  });

  test("upgrades a version 1 store in place when it is opened for writing, keeping every record", () => {
    const path = join(workspace.directory(), "store.sqlite");
    const first = workspace.open(path);
    first.importRecords(unit().records);
    const before = JSON.stringify(first.counts());
    first.close();
    // What a store written before deletions and opt-ins existed looks like.
    const raw = new Database(path);
    raw.run("DROP TABLE copy_deletions");
    raw.run("DROP TABLE destination_opt_ins");
    raw.run("PRAGMA user_version = 1");
    raw.close();

    // A handle that must not write refuses it, and leaves it as it was.
    expect(() => openExistingStore({ project: "demo", path })).toThrow(StoreNeedsUpgradeError);
    const untouched = new Database(path);
    expect((untouched.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    untouched.close();

    const upgraded = workspace.open(path);
    expect(JSON.stringify(upgraded.counts())).toBe(before);
    expect(upgraded.enableDestination("judge-cloud").destination).toBe("judge-cloud");
    expect(upgraded.deletions()).toEqual([]);
    const after = new Database(path);
    expect((after.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(2);
    after.close();
    expect(openExistingStore({ project: "demo", path })?.destinations()).toHaveLength(1);
  });

  test("refuses a store from before the oldest readable version", () => {
    const path = join(workspace.directory(), "store.sqlite");
    workspace.open(path).close();
    const raw = new Database(path);
    raw.run("PRAGMA user_version = 0");
    raw.close();
    expect(() => openStore({ project: "demo", path })).toThrow(/no migration/);
  });

  test("refuses a file that is not an Assay store, whether it is a database or not", () => {
    const directory = workspace.directory();
    const text = join(directory, "notes.sqlite");
    writeFileSync(text, "just some notes, not a database at all\n".repeat(20));
    expect(() => openStore({ project: "demo", path: text })).toThrow(NotAStoreError);

    const foreign = join(directory, "other.sqlite");
    const raw = new Database(foreign, { create: true });
    raw.run("CREATE TABLE things (id INTEGER)");
    raw.close();
    expect(() => openStore({ project: "demo", path: foreign })).toThrow(NotAStoreError);
  });

  test("reopens its own store, and refuses to serve a different project from it", () => {
    const path = join(workspace.directory(), "store.sqlite");
    const first = workspace.open(path);
    first.importRecords(unit().records);
    first.close();

    const again = workspace.open(path);
    expect(again.counts().run.identities).toBe(1);
    expect(() => openStore({ project: "other", path })).toThrow(StoreProjectMismatchError);
  });
});

describe("private files", () => {
  test("creates directories as 0700 and the store and its side files as 0600", () => {
    const root = workspace.directory();
    const path = join(root, "a", "b", "store.sqlite");
    const store = workspace.open(path);
    store.importRecords(unit().records);

    expect(mode(join(root, "a"))).toBe(0o700);
    expect(mode(join(root, "a", "b"))).toBe(0o700);
    const files = readdirSync(join(root, "a", "b"));
    expect(files).toContain("store.sqlite");
    for (const file of files) expect(mode(join(root, "a", "b", file)), file).toBe(0o600);
  });
});

describe("opening an existing store", () => {
  test("finds nothing where there is no file, and creates nothing", () => {
    const directory = workspace.directory();
    const path = join(directory, "not", "yet", "store.sqlite");
    expect(openExistingStore({ project: "demo", path })).toBeUndefined();
    expect(existsSync(join(directory, "not"))).toBe(false);
  });

  test("refuses a blank or foreign file without initializing it", () => {
    const directory = workspace.directory();
    const blank = join(directory, "blank.sqlite");
    writeFileSync(blank, "");
    const empty = join(directory, "empty.sqlite");
    new Database(empty, { create: true }).close();
    const text = join(directory, "notes.sqlite");
    writeFileSync(text, "just some notes, not a database at all\n".repeat(20));
    const before = readdirSync(directory).sort();
    const sizes = [blank, empty, text].map((file) => statSync(file).size);

    for (const path of [blank, empty, text]) {
      expect(() => openExistingStore({ project: "demo", path }), path).toThrow(NotAStoreError);
    }
    expect(readdirSync(directory).sort()).toEqual(before);
    expect([blank, empty, text].map((file) => statSync(file).size)).toEqual(sizes);
    // Opening it for real is still what initializes a blank file.
    workspace.open(blank).close();
    expect(statSync(blank).size).toBeGreaterThan(0);
  });

  test("opens a store that exists, with its evidence and its checks intact", () => {
    const path = join(workspace.directory(), "store.sqlite");
    const created = workspace.open(path);
    created.importRecords(unit().records);
    created.restrict("under review");
    created.close();

    const store = openExistingStore({ project: "demo", path });
    if (store === undefined) throw new Error("expected the store to open");
    try {
      expect(store.restriction()?.reason).toBe("under review");
      expect(() => store.listRuns()).toThrow(ProjectRestrictedError);
      store.lift();
      expect(store.listRuns()).toHaveLength(1);
    } finally {
      store.close();
    }
    expect(() => openExistingStore({ project: "other", path })).toThrow(StoreProjectMismatchError);
  });
});

describe("default location", () => {
  test("is a per-project directory under the user's data home, outside the repository and .agents", () => {
    const home = workspace.directory();
    const path = resolveStorePath({ project: "sobremesa", env: { HOME: home } });
    expect(path).toBe(join(home, ".local", "share", "assay", "projects", "sobremesa", "store.sqlite"));
    expect(path.startsWith(`${REPOSITORY_ROOT}/`)).toBe(false);
    expect(path.split("/")).not.toContain(".agents");

    const xdg = workspace.directory();
    expect(resolveStorePath({ project: "pho", env: { HOME: home, XDG_DATA_HOME: xdg } })).toBe(
      join(xdg, "assay", "projects", "pho", "store.sqlite"),
    );
    // A relative XDG_DATA_HOME is not a usable base, so HOME applies.
    expect(resolveStorePath({ project: "pho", env: { HOME: home, XDG_DATA_HOME: "relative/dir" } })).toBe(
      join(home, ".local", "share", "assay", "projects", "pho", "store.sqlite"),
    );
  });

  test("is refused when it would land inside a repository or the memory directory", () => {
    const base = workspace.directory();
    const repository = join(base, "checkout");
    mkdirSync(join(repository, ".git"), { recursive: true });
    expect(() => resolveStorePath({ project: "demo", env: { HOME: repository } })).toThrow(
      StoreLocationError,
    );
    expect(() => resolveStorePath({ project: "demo", env: { HOME: join(repository, "sub") } })).toThrow(
      StoreLocationError,
    );

    const vault = join(base, "project", ".agents");
    mkdirSync(vault, { recursive: true });
    expect(() => resolveStorePath({ project: "demo", env: { HOME: vault } })).toThrow(StoreLocationError);
    expect(() => assertOutsideRepositories(join(REPOSITORY_ROOT, "store.sqlite"))).toThrow(
      StoreLocationError,
    );
  });

  test("is refused when a symbolic link leads the data home into a repository or the memory directory", () => {
    const base = workspace.directory();
    const repository = join(base, "checkout");
    mkdirSync(join(repository, ".git"), { recursive: true });
    mkdirSync(join(repository, "data"));
    const vault = join(base, "project", ".agents");
    mkdirSync(vault, { recursive: true });
    const home = workspace.directory();
    for (const target of [join(repository, "data"), repository, vault]) {
      const link = join(base, `link-${basename(target)}`);
      symlinkSync(target, link);
      expect(() => resolveStorePath({ project: "demo", env: { HOME: home, XDG_DATA_HOME: link } })).toThrow(
        StoreLocationError,
      );
    }
    // A link to somewhere clean is fine.
    const clean = workspace.directory();
    symlinkSync(clean, join(base, "link-clean"));
    expect(() =>
      resolveStorePath({ project: "demo", env: { HOME: home, XDG_DATA_HOME: join(base, "link-clean") } }),
    ).not.toThrow();
  });

  test("rejects project names that are not one safe directory name", () => {
    const env = { HOME: workspace.directory() };
    for (const project of ["", "..", "a/b", ".hidden", "x".repeat(65), "with space"]) {
      expect(() => resolveStorePath({ project, env }), project).toThrow(StoreLocationError);
    }
  });

  test("is where openStore puts a store when no path is given", () => {
    const home = workspace.directory();
    const store = openStore({ project: "sobremesa", env: { HOME: home } });
    try {
      store.importRecords(
        unit()
          .records.filter((r) => r.kind === "source")
          .map((r) => ({ ...r, project: "sobremesa" })),
      );
      expect(store.path).toBe(
        join(home, ".local", "share", "assay", "projects", "sobremesa", "store.sqlite"),
      );
      expect(mode(dirname(store.path))).toBe(0o700);
      expect(mode(store.path)).toBe(0o600);
      expect(store.counts().source.identities).toBe(1);
    } finally {
      store.close();
    }
  });
});

describe("concurrent writers", () => {
  test("are serialized: two processes importing into one new store lose nothing", async () => {
    const path = join(workspace.directory(), "nested", "store.sqlite");
    const children = ["a", "b"].map((id) =>
      Bun.spawn([process.execPath, join(import.meta.dir, "writer.ts"), path, id, "15"], {
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const results = await Promise.all(
      children.map(async (child) => ({
        code: await child.exited,
        out: await new Response(child.stdout).text(),
        err: await new Response(child.stderr).text(),
      })),
    );
    for (const result of results) {
      expect(result.err).toBe("");
      expect(result.out.trim()).toBe("ok");
      expect(result.code).toBe(0);
    }

    const store = workspace.open(path);
    const perUnit = unit().records.length;
    const counts = store.counts();
    // 15 distinct runs per writer plus one run both of them kept re-importing.
    expect(counts.run).toEqual({ identities: 31, versions: 31, conflicts: 0 });
    expect(counts.observation.identities).toBe(31 * 4);
    expect(counts.source.versions).toBe(31);
    expect(Object.values(counts).reduce((sum, c) => sum + c.versions, 0)).toBe(31 * perUnit);
  });

  test("a writer that cannot get the lock in time is rejected, writes nothing, and can retry", () => {
    const path = join(workspace.directory(), "store.sqlite");
    const store = workspace.open(path, { busyTimeoutMs: 50 });
    const other = new Database(path);
    other.run("BEGIN IMMEDIATE");
    try {
      expect(() => store.importRecords(unit().records)).toThrow(StoreBusyError);
      expect(() => store.restrict("held")).toThrow(StoreBusyError);
    } finally {
      other.run("ROLLBACK");
      other.close();
    }
    expect(store.counts().run.versions).toBe(0);
    expect(store.restriction()).toBeUndefined();

    expect(store.importRecords(unit().records).stored).toBe(unit().records.length);
  });
});
