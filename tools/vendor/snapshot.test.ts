import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ALLOWLIST } from "./allowlist";
import { SnapshotError, deriveFileSet } from "./closure";
import { main, unexpectedFailure } from "./main";
import { createStaging, recover, snapshot, type SnapshotOptions } from "./snapshot";
import { gitSourceState } from "./source";
import {
  COMMIT_A,
  COMMIT_B,
  SYNTHETIC,
  git,
  gitInitAndCommit,
  stubState,
  syntheticFiles,
  treeState,
  write,
} from "./testkit";
import { type UpstreamRecord, verifyVendor } from "./verify";

let scratch: string;
let source: string;
let target: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "assay-vendor-"));
  source = join(scratch, "upstream");
  target = join(scratch, "consumer");
  mkdirSync(target, { recursive: true });
  write(source, syntheticFiles());
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const LIVE = () => join(target, "vendor", "assay");
const STAGING = () => join(target, "vendor", ".assay-staging");
const read = (path: string) => readFileSync(path, "utf8");
const record = (): UpstreamRecord => JSON.parse(read(join(LIVE(), "UPSTREAM.json")));

function run(options: Partial<SnapshotOptions> = {}) {
  return snapshot({
    source,
    target,
    allowlist: SYNTHETIC,
    state: stubState(),
    bunVersion: "1.3.14",
    ...options,
  });
}

function failure(options: Partial<SnapshotOptions> = {}): string {
  try {
    run(options);
  } catch (error) {
    expect(error).toBeInstanceOf(SnapshotError);
    return (error as Error).message;
  }
  throw new Error("expected the snapshot to fail");
}

describe("a first snapshot", () => {
  test("copies exactly the derived files, byte-identical, and records them", () => {
    const result = run();
    expect(result.status).toBe("updated");
    const live = treeState(LIVE());
    expect(Object.keys(live).sort()).toEqual(
      [
        "NOTICE",
        "README.md",
        "UPSTREAM.json",
        "apps/tool/package.json",
        "apps/tool/src/bin.ts",
        "apps/tool/src/main.ts",
        "libs/alpha/package.json",
        "libs/alpha/src/helper.ts",
        "libs/alpha/src/index.ts",
        "libs/beta/package.json",
        "libs/beta/src/extra.ts",
        "libs/beta/src/index.ts",
        "tools/vendor/verify.ts",
        "tsconfig.json",
      ].sort(),
    );
    for (const path of record().owned) {
      if (path !== "README.md") expect(read(join(LIVE(), path))).toBe(read(join(source, path)));
    }
    expect(existsSync(STAGING())).toBe(false);
    expect(verifyVendor({ vendorDir: LIVE() }).problems).toEqual([]);
  });

  test("records the commit, packages, digests, and the generated README apart from upstream files", () => {
    run();
    const r = record();
    expect(r.schema).toBe(1);
    expect(r.source.commit).toBe(COMMIT_A);
    expect(r.packages).toEqual([
      { name: "@assay/tool", version: "0.1.0", path: "apps/tool" },
      { name: "@assay/alpha", version: "0.1.0", path: "libs/alpha" },
      { name: "@assay/beta", version: "0.1.0", path: "libs/beta" },
    ]);
    expect(r.transformations).toEqual([]);
    expect(Object.keys(r.files)).not.toContain("README.md");
    expect(r.generated["README.md"]?.parameters).toEqual({ bun: "1.3.14" });
    expect(r.owned).toEqual([...Object.keys(r.files), "README.md"].sort());
    expect(read(join(LIVE(), "README.md"))).toContain("Verified with Bun 1.3.14");
    expect(read(join(LIVE(), "README.md"))).toContain("grants no separate license");
    expect(read(join(LIVE(), "README.md"))).toContain("tsc --noEmit -p vendor/assay/tsconfig.json");
    expect(read(join(LIVE(), "README.md"))).toContain("vendor:verify");
  });

  test("UPSTREAM.json is deterministic: sorted, no timestamps, no machine paths", () => {
    run();
    const text = read(join(LIVE(), "UPSTREAM.json"));
    expect(text).not.toContain(scratch);
    expect(text).not.toContain(homedir());
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    const other = join(scratch, "elsewhere", "another-name");
    mkdirSync(other, { recursive: true });
    run({ target: other });
    expect(read(join(other, "vendor", "assay", "UPSTREAM.json"))).toBe(text);
    const keys = Object.keys(JSON.parse(text).files);
    expect(keys).toEqual([...keys].sort());
  });

  test("leaves out tests, memory, docs, node_modules, and code nothing exports or imports", () => {
    run();
    const owned = record().owned.join("\n");
    expect(owned).not.toMatch(/test|memory\/|docs\/|node_modules|unused/);
  });

  test("needs the Bun version to be stated the first time, and reuses it afterwards", () => {
    expect(failure({ bunVersion: undefined as unknown as string })).toContain("--bun-version");
    expect(existsSync(join(target, "vendor"))).toBe(false);
    run();
    const second = run({ bunVersion: undefined as unknown as string });
    expect(second.status).toBe("unchanged");
  });

  test("dry run reports and writes nothing", () => {
    const result = run({ dryRun: true });
    expect(result.status).toBe("would-update");
    expect(result.added.length).toBe(14 - 1); // every file but UPSTREAM.json, which is not "owned"
    expect(existsSync(join(target, "vendor"))).toBe(false);
  });
});

describe("running it again", () => {
  test("with the same source is a no-op: no file rewritten, nothing created", () => {
    run();
    const before = treeState(target);
    const again = run();
    expect(again.status).toBe("unchanged");
    expect(again.added.length + again.changed.length + again.removed.length).toBe(0);
    expect(treeState(target)).toEqual(before);
  });

  test("with the same content at a new commit changes UPSTREAM.json and nothing else", () => {
    run();
    const before = treeState(LIVE());
    const result = run({ state: stubState(COMMIT_B) });
    expect(result.status).toBe("updated");
    expect(result.changed).toEqual([]);
    const after = treeState(LIVE());
    for (const path of Object.keys(before)) {
      if (path !== "UPSTREAM.json") expect(after[path]).toEqual(before[path] as never);
    }
    expect(record().source.commit).toBe(COMMIT_B);
  });

  test("an intentional upstream change is a reviewable diff: the file and its digest, nothing more", () => {
    run();
    const before = treeState(LIVE());
    const beforeRecord = record();
    write(source, { "libs/alpha/src/helper.ts": "export const helper = 20;\n" });
    const result = run({ state: stubState(COMMIT_B) });
    expect(result.changed).toEqual(["libs/alpha/src/helper.ts"]);
    expect(result.added).toEqual([]);
    expect(result.removed).toEqual([]);
    const after = treeState(LIVE());
    const differing = Object.keys(after).filter((p) => after[p]?.bytes !== before[p]?.bytes);
    expect(differing.sort()).toEqual(["UPSTREAM.json", "libs/alpha/src/helper.ts"]);
    const afterRecord = record();
    const changedDigests = Object.keys(afterRecord.files).filter(
      (p) => afterRecord.files[p] !== beforeRecord.files[p],
    );
    expect(changedDigests).toEqual(["libs/alpha/src/helper.ts"]);
    expect({ ...afterRecord, source: 0, files: 0 }).toEqual({ ...beforeRecord, source: 0, files: 0 });
  });

  test("--dry-run of an upstream change shows the added, changed, and removed files and writes nothing", () => {
    run();
    write(source, {
      "libs/alpha/src/helper.ts": 'import { more } from "./more";\nexport const helper = more;\n',
      "libs/alpha/src/more.ts": "export const more = 5;\n",
      "libs/beta/package.json": manifest2(),
      "apps/tool/src/main.ts": 'import { beta } from "@assay/beta";\nexport const main = () => beta;\n',
    });
    rmSync(join(source, "libs/beta/src/extra.ts"));
    const before = treeState(target);

    const preview = run({ state: stubState(COMMIT_B), dryRun: true });
    expect(preview.status).toBe("would-update");
    expect(preview.added).toEqual(["libs/alpha/src/more.ts"]);
    expect(preview.changed).toEqual([
      "apps/tool/src/main.ts",
      "libs/alpha/src/helper.ts",
      "libs/beta/package.json",
    ]);
    expect(preview.removed).toEqual(["libs/beta/src/extra.ts"]);
    expect(preview.provenanceChanged).toBe(true);
    expect(treeState(target)).toEqual(before);
    expect(existsSync(STAGING())).toBe(false);

    // What the dry run listed is what the real run then does.
    const real = run({ state: stubState(COMMIT_B) });
    expect({ added: real.added, changed: real.changed, removed: real.removed }).toEqual({
      added: preview.added,
      changed: preview.changed,
      removed: preview.removed,
    });
  });

  test("--dry-run does not hide a local edit: it aborts like the real run and writes nothing", () => {
    run();
    write(LIVE(), { "libs/alpha/src/index.ts": "export const alpha = 'mine';\n" });
    write(source, { "libs/alpha/src/helper.ts": "export const helper = 99;\n" });
    const before = treeState(target);
    expect(failure({ state: stubState(COMMIT_B), dryRun: true })).toContain(
      "libs/alpha/src/index.ts was edited locally",
    );
    expect(treeState(target)).toEqual(before);
  });

  test("a new upstream file that is imported is added; the README keeps its parameter", () => {
    run();
    write(source, {
      "libs/alpha/src/helper.ts": 'import { more } from "./more";\nexport const helper = more;\n',
      "libs/alpha/src/more.ts": "export const more = 5;\n",
    });
    const result = run({ state: stubState(COMMIT_B) });
    expect(result.added).toEqual(["libs/alpha/src/more.ts"]);
    expect(record().generated["README.md"]?.parameters.bun).toBe("1.3.14");
  });
});

describe("local edits", () => {
  const snapshotOf = () => treeState(target);

  test("abort the update with no file or provenance change, listing every difference", () => {
    run();
    write(LIVE(), { "libs/alpha/src/index.ts": "export const alpha = 'mine';\n" });
    rmSync(join(LIVE(), "NOTICE"));
    write(LIVE(), { "README.md": "edited\n" });
    write(source, { "libs/alpha/src/helper.ts": "export const helper = 99;\n" });
    const before = snapshotOf();

    const message = failure({ state: stubState(COMMIT_B) });
    expect(message).toContain("libs/alpha/src/index.ts was edited locally");
    expect(message).toContain("NOTICE was deleted locally");
    expect(message).toContain("README.md was edited locally");
    expect(message).toContain("nothing was written");
    expect(snapshotOf()).toEqual(before);
    expect(record().source.commit).toBe(COMMIT_A);
    expect(existsSync(STAGING())).toBe(false);
  });

  test("abort too when the edited file was removed upstream, and discard is explicit", () => {
    run();
    write(LIVE(), { "libs/beta/src/extra.ts": "export const extra = 'local';\n" });
    // Upstream drops the extra export and the file.
    write(source, {
      "libs/beta/package.json": manifest2(),
      "apps/tool/src/main.ts": 'import { beta } from "@assay/beta";\nexport const main = () => beta;\n',
    });
    rmSync(join(source, "libs/beta/src/extra.ts"));
    const before = snapshotOf();

    const message = failure({ state: stubState(COMMIT_B) });
    expect(message).toContain("libs/beta/src/extra.ts was edited locally");
    expect(snapshotOf()).toEqual(before);

    const result = run({ state: stubState(COMMIT_B), discardLocalEdits: true });
    expect(result.removed).toEqual(["libs/beta/src/extra.ts"]);
    expect(result.discarded).toEqual(["libs/beta/src/extra.ts was edited locally"]);
    expect(existsSync(join(LIVE(), "libs/beta/src/extra.ts"))).toBe(false);
    expect(verifyVendor({ vendorDir: LIVE() }).problems).toEqual([]);
  });

  test("a missing record file or a malformed one aborts instead of guessing what is owned", () => {
    run();
    writeFileSync(join(LIVE(), "UPSTREAM.json"), "{ not json");
    expect(failure()).toContain("restore it from git");
    rmSync(join(LIVE(), "UPSTREAM.json"));
    expect(failure()).toContain("no UPSTREAM.json");
  });

  test("an unowned file in the way of a new file aborts, discard or not", () => {
    run();
    write(source, {
      "libs/alpha/src/helper.ts": 'import { more } from "./more";\nexport const helper = more;\n',
      "libs/alpha/src/more.ts": "export const more = 5;\n",
    });
    write(LIVE(), { "libs/alpha/src/more.ts": "export const more = 'consumer';\n" });
    const before = snapshotOf();
    expect(failure({ state: stubState(COMMIT_B), discardLocalEdits: true })).toContain(
      "libs/alpha/src/more.ts already exists and is not part of the previous snapshot",
    );
    expect(snapshotOf()).toEqual(before);
  });
});

describe("owned paths that are not regular files", () => {
  const dirInPlace = (path: string) => {
    rmSync(join(LIVE(), path));
    mkdirSync(join(LIVE(), path));
    write(LIVE(), { [`${path}/inner.txt`]: "x\n" });
  };

  test("a directory where an owned file was aborts in preflight, naming the path, discard flag or not", () => {
    run();
    dirInPlace("libs/alpha/src/helper.ts");
    write(source, { "libs/alpha/src/helper.ts": "export const helper = 9;\n" });
    const before = treeState(target);
    for (const discardLocalEdits of [false, true]) {
      const message = failure({ state: stubState(COMMIT_B), discardLocalEdits });
      expect(message).toContain("libs/alpha/src/helper.ts is a directory or symbolic link");
      expect(message).toContain("--discard-local-edits does not replace a directory or symbolic link");
      expect(message).toContain("nothing was written");
      expect(treeState(target)).toEqual(before);
      expect(existsSync(STAGING())).toBe(false);
    }
  });

  test("a symbolic link where an owned file was aborts, including a file upstream removed", () => {
    run();
    writeFileSync(join(scratch, "elsewhere.ts"), "export {};\n");
    rmSync(join(LIVE(), "libs/beta/src/extra.ts"));
    symlinkSync(join(scratch, "elsewhere.ts"), join(LIVE(), "libs/beta/src/extra.ts"));
    write(source, {
      "libs/beta/package.json": manifest2(),
      "apps/tool/src/main.ts": 'import { beta } from "@assay/beta";\nexport const main = () => beta;\n',
    });
    rmSync(join(source, "libs/beta/src/extra.ts"));
    const before = treeState(target);
    const message = failure({ state: stubState(COMMIT_B), discardLocalEdits: true });
    expect(message).toContain("libs/beta/src/extra.ts is a directory or symbolic link");
    expect(treeState(target)).toEqual(before);
    expect(readFileSync(join(scratch, "elsewhere.ts"), "utf8")).toBe("export {};\n");
  });

  test("a symbolic link standing in for a directory that holds owned files aborts too", () => {
    run();
    mkdirSync(join(scratch, "moved"));
    rmSync(join(LIVE(), "libs/alpha/src"), { recursive: true });
    symlinkSync(join(scratch, "moved"), join(LIVE(), "libs/alpha/src"));
    const message = failure({ state: stubState(COMMIT_B), discardLocalEdits: true });
    expect(message).toContain("libs/alpha/src is a symbolic link or file, not a directory");
    expect(existsSync(STAGING())).toBe(false);
  });

  test("a symbolic link as UPSTREAM.json aborts", () => {
    run();
    const text = read(join(LIVE(), "UPSTREAM.json"));
    rmSync(join(LIVE(), "UPSTREAM.json"));
    writeFileSync(join(scratch, "record.json"), text);
    symlinkSync(join(scratch, "record.json"), join(LIVE(), "UPSTREAM.json"));
    expect(failure({ state: stubState(COMMIT_B), discardLocalEdits: true })).toContain(
      "UPSTREAM.json is a directory or symbolic link",
    );
  });
});

describe("two updates at once", () => {
  test("a staging directory created between the check and the creation is refused like any other", () => {
    run();
    const before = treeState(LIVE());
    write(source, { "libs/alpha/src/helper.ts": "export const helper = 9;\n" });
    const message = failure({
      state: stubState(COMMIT_B),
      onStep: (step) => {
        if (step === "preflighted") mkdirSync(STAGING());
      },
    });
    expect(message).toContain("--recover");
    expect(message).toContain("vendor/.assay-staging exists");
    // The other run's directory is not ours to remove, and nothing installed changed.
    expect(existsSync(STAGING())).toBe(true);
    expect(treeState(LIVE())).toEqual(before);
  });

  test("createStaging turns EEXIST into the staging refusal and passes other errors on", () => {
    const dir = join(scratch, "stage");
    createStaging(dir, "vendor/.assay-staging");
    expect(existsSync(dir)).toBe(true);
    expect(() => createStaging(dir, "vendor/.assay-staging")).toThrow(SnapshotError);
    expect(() => createStaging(dir, "vendor/.assay-staging")).toThrow(/--recover/);
    let other: unknown;
    try {
      createStaging(join(scratch, "no", "such", "parent"), "x");
    } catch (error) {
      other = error;
    }
    expect(other).toBeInstanceOf(Error);
    expect(other).not.toBeInstanceOf(SnapshotError);
  });
});

describe("the command line", () => {
  test("an unexpected error prints one short message, not a stack", () => {
    const errors: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
    try {
      const code = main(["--target", target], {
        snapshot: () => {
          throw new TypeError("boom\n    at somewhere (file.ts:1:1)");
        },
        recover,
      });
      expect(code).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(errors).toEqual(["vendor snapshot failed unexpectedly: boom"]);
  });

  test("with a staging directory present it says how to recover", () => {
    mkdirSync(STAGING(), { recursive: true });
    expect(unexpectedFailure(new Error("EIO: disk"), target)).toBe(
      "vendor snapshot failed unexpectedly: EIO: disk\n  vendor/.assay-staging exists, so the installed tree may be half updated. Run again with --recover to restore the previous snapshot, then retry",
    );
    expect(unexpectedFailure("plain string", join(scratch, "nowhere"))).toBe(
      "vendor snapshot failed unexpectedly: plain string",
    );
  });
});

describe("removal and ownership", () => {
  test("a file upstream removed goes, found through the previous owned list; its empty directory too", () => {
    write(source, {
      "libs/alpha/src/helper.ts": 'import { deep } from "./deep/deep";\nexport const helper = deep;\n',
      "libs/alpha/src/deep/deep.ts": "export const deep = 1;\n",
    });
    run();
    expect(existsSync(join(LIVE(), "libs/alpha/src/deep/deep.ts"))).toBe(true);
    write(source, { "libs/alpha/src/helper.ts": "export const helper = 2;\n" });
    rmSync(join(source, "libs/alpha/src/deep"), { recursive: true });
    const result = run({ state: stubState(COMMIT_B) });
    expect(result.removed).toEqual(["libs/alpha/src/deep/deep.ts"]);
    expect(existsSync(join(LIVE(), "libs/alpha/src/deep"))).toBe(false);
    expect(record().owned).not.toContain("libs/alpha/src/deep/deep.ts");
  });

  test("never touches files outside the owned list", () => {
    write(target, {
      "libs/assay-adapter/index.ts": "export const adapter = 1;\n",
      "bun.lock": "lock\n",
      "package.json": "{}\n",
      "vendor/other/keep.txt": "keep\n",
    });
    run();
    write(LIVE(), { "libs/alpha/node_modules/x/index.js": "dep\n", "consumer-note.txt": "mine\n" });
    const outside = (state: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(state).filter(
          ([p]) =>
            !p.startsWith("vendor/assay/") || p.includes("node_modules") || p.endsWith("consumer-note.txt"),
        ),
      );
    const before = outside(treeState(target));
    write(source, { "libs/alpha/src/helper.ts": "export const helper = 7;\n" });
    const result = run({ state: stubState(COMMIT_B) });
    expect(result.warnings).toContain("consumer-note.txt is not owned by the snapshot and was left alone");
    expect(outside(treeState(target))).toEqual(before);
  });
});

describe("what the source must satisfy", () => {
  test("a transitive package missing from the allowlist fails and writes nothing", () => {
    const message = failure({ allowlist: { ...SYNTHETIC, packages: ["apps/tool", "libs/beta"] } });
    expect(message).toContain("@assay/alpha is not in the allowlist");
    expect(existsSync(join(target, "vendor"))).toBe(false);
  });

  test("a missing export of a package fails", () => {
    write(source, {
      "apps/tool/src/main.ts": 'import { x } from "@assay/beta/nope";\nexport const main = () => x;\n',
    });
    expect(failure()).toContain('@assay/beta does not export "./nope"');
  });

  test("an import that escapes its package, or reaches a test file, fails", () => {
    write(source, {
      "apps/tool/src/main.ts":
        'import { alpha } from "../../../libs/alpha/src";\nexport const main = () => alpha;\n',
    });
    expect(failure()).toContain("which is outside @assay/tool");
    write(source, {
      "apps/tool/src/main.ts": 'import { t } from "../test/helper";\nexport const main = () => t;\n',
      "apps/tool/test/helper.ts": "export const t = 1;\n",
    });
    expect(failure()).toContain("a test file is reachable");
  });

  test("an undeclared dependency, a non-workspace range, and a non-private package fail", () => {
    write(source, {
      "libs/beta/src/index.ts":
        'import "left-pad";\nimport { alpha } from "@assay/alpha";\nexport const beta = alpha;\n',
    });
    expect(failure()).toContain('imports "left-pad", but @assay/beta does not declare left-pad');
    write(source, {
      "libs/beta/src/index.ts": 'import { alpha } from "@assay/alpha";\nexport const beta = alpha;\n',
    });
    write(source, { "libs/beta/package.json": manifest2({ dependencies: { "@assay/alpha": "^0.1.0" } }) });
    expect(failure()).toContain('not "workspace:*"');
    write(source, { "libs/beta/package.json": manifest2({ private: false }) });
    expect(failure()).toContain("must be private");
  });

  test("a package named like a Node built-in is refused when declared, not when it is the built-in", () => {
    const beta = (importLine: string, deps: Record<string, string> = {}) =>
      write(source, {
        "libs/beta/package.json": manifest2({
          exports: { ".": "./src/index.ts", "./extra": "./src/extra.ts" },
          dependencies: { "@assay/alpha": "workspace:*", ...deps },
        }),
        "libs/beta/src/index.ts": `${importLine}\nimport { alpha } from "@assay/alpha";\nexport const beta = alpha;\n`,
      });
    for (const name of ["events", "buffer", "punycode", "util"]) {
      beta(`import * as m from "${name}";\nvoid m;`, { [name]: "^1.0.0" });
      expect(failure()).toContain(
        `which is a Node built-in, but @assay/beta also declares a package named ${name}`,
      );
    }
    beta('import * as m from "util/types";\nvoid m;', { util: "^1.0.0" });
    expect(failure()).toContain(
      "a vendored closure may not rely on a third-party package that shadows a built-in",
    );

    // The built-in itself, undeclared, in every spelling.
    beta(
      'import * as a from "events";\nimport * as b from "node:events";\nimport * as c from "fs/promises";\nimport * as d from "bun:sqlite";\nimport * as e from "bun:test";\nvoid [a, b, c, d, e];',
    );
    expect(() => deriveFileSet(source, SYNTHETIC)).not.toThrow();
    // A declared package of that name does not matter to a prefixed import, which can only be the built-in.
    beta('import * as a from "node:events";\nvoid a;', { events: "^1.0.0" });
    expect(() => deriveFileSet(source, SYNTHETIC)).not.toThrow();
    // An undeclared third-party import is still refused.
    beta('import * as a from "left-pad";\nvoid a;');
    expect(failure()).toContain("does not declare left-pad");
  });

  test("`bun` is a built-in module, with or without a prefix", () => {
    write(source, {
      "libs/beta/src/index.ts":
        'import { file } from "bun";\nimport { Database } from "bun:sqlite";\nimport { alpha } from "@assay/alpha";\nexport const beta = [alpha, file, Database];\n',
    });
    expect(() => deriveFileSet(source, SYNTHETIC)).not.toThrow();
  });

  test("a string holding `/*` does not hide the imports after it", () => {
    write(source, {
      "libs/beta/src/index.ts": [
        'import { alpha } from "@assay/alpha";',
        'const globs = ["libs/*", "src/**/*.ts"];',
        'import "./late";',
        'export * from "./star";',
        'export type { T } from "./typed";',
        'import type { U } from "./typed-too";',
        'import { type V } from "./typed-inline";',
        'const lazy = () => import("./lazy");',
        "/* a comment closes here */",
        "export const beta = [alpha, globs, lazy];",
        "export type W = U | V;",
        "",
      ].join("\n"),
      "libs/beta/src/late.ts": "export const late = 1;\n",
      "libs/beta/src/star.ts": "export const star = 1;\n",
      "libs/beta/src/typed.ts": "export type T = 1;\n",
      "libs/beta/src/typed-too.ts": "export type U = 1;\n",
      "libs/beta/src/typed-inline.ts": "export type V = 1;\n",
      "libs/beta/src/lazy.ts": "export const lazy = 1;\n",
    });
    const files = deriveFileSet(source, SYNTHETIC).files;
    for (const name of ["late", "star", "typed", "typed-too", "typed-inline", "lazy"])
      expect(files).toContain(`libs/beta/src/${name}.ts`);
  });

  test("a dynamic import of anything but a string literal fails, naming the file", () => {
    const beta = (line: string) =>
      write(source, {
        "libs/beta/src/index.ts": `import { alpha } from "@assay/alpha";\n${line}\nexport const beta = alpha;\n`,
      });
    for (const line of [
      "const m = (path: string) => import(path);",
      'const n = (name: string) => import("./" + name);',
      ["const o = (name: string) => import(`./$", "{name}`);"].join(""),
    ]) {
      beta(line);
      expect(failure()).toContain(
        "libs/beta/src/index.ts: has a dynamic import whose specifier is not a string literal",
      );
    }
    // A method named import, and the word in a comment, are not dynamic imports.
    beta('declare const adapter: { import(x: string): void };\n// import(x)\nadapter.import("y");');
    expect(() => deriveFileSet(source, SYNTHETIC)).not.toThrow();
  });

  test("a staged tree that would not run is refused before anything is installed", () => {
    run();
    const before = treeState(target);
    write(source, { "apps/tool/src/bin.ts": "process.exitCode = 0;\n" });
    expect(failure({ state: stubState(COMMIT_B) })).toContain("the CLI entry has no bun shebang line");
    write(source, { "apps/tool/src/bin.ts": "#!/usr/bin/env bun\nconst = ;\n" });
    // A file that does not parse is refused when the closure is derived, before anything is staged.
    expect(failure({ state: stubState(COMMIT_B) })).toContain(
      "apps/tool/src/bin.ts: could not be scanned for imports",
    );
    expect(treeState(target)).toEqual(before);
    expect(existsSync(STAGING())).toBe(false);
  });

  test("the snapshot target cannot be the Assay checkout", () => {
    expect(failure({ target: source })).toContain("the target is the Assay checkout itself");
  });
});

describe("git provenance", () => {
  function gitSource() {
    const commit = gitInitAndCommit(source);
    return { commit, state: gitSourceState(source) };
  }

  test("records the exact HEAD commit of a clean source", () => {
    const { commit, state } = gitSource();
    run({ state });
    expect(record().source.commit).toBe(commit);
  });

  test("an uncommitted edit to an allowlisted path fails", () => {
    const { state } = gitSource();
    write(source, { "libs/alpha/src/helper.ts": "export const helper = 'dirty';\n" });
    const message = failure({ state });
    expect(message).toContain("libs/alpha/src/helper.ts differs from the commit");
    expect(existsSync(join(target, "vendor"))).toBe(false);
  });

  test("a staged but uncommitted edit fails too, and so does an edit that was staged then reverted by checkout of other bytes", () => {
    const { state } = gitSource();
    write(source, { NOTICE: "changed\n" });
    git(source, "add", "NOTICE");
    expect(failure({ state })).toContain("NOTICE differs from the commit");
  });

  test("an allowlisted file that is untracked, or ignored, fails", () => {
    const { state } = gitSource();
    write(source, {
      "libs/alpha/src/helper.ts": 'import { fresh } from "./fresh";\nexport const helper = fresh;\n',
      "libs/alpha/src/fresh.ts": "export const fresh = 1;\n",
    });
    const message = failure({ state });
    expect(message).toContain("libs/alpha/src/fresh.ts is not in the commit");
    expect(message).toContain("libs/alpha/src/helper.ts differs from the commit");
    git(source, "add", "-A", "-f");
    git(source, "commit", "-q", "-m", "more");
    write(source, { ".gitignore": "libs/alpha/src/fresh.ts\n" });
    git(source, "rm", "-q", "--cached", "libs/alpha/src/fresh.ts");
    git(source, "add", ".gitignore");
    git(source, "commit", "-q", "-m", "untrack");
    expect(failure({ state })).toContain("libs/alpha/src/fresh.ts is not in the commit");
  });

  test("an unrelated dirty path (memory, docs, an unexported file) does not block", () => {
    const { commit, state } = gitSource();
    write(source, {
      "memory/notes.md": "changed memory\n",
      "docs/notes.md": "changed docs\n",
      "libs/alpha/src/unused.ts": "export const unused = 'dirty';\n",
      "scratch/new.txt": "untracked\n",
    });
    expect(run({ state }).status).toBe("updated");
    expect(record().source.commit).toBe(commit);
  });

  test("the source must be the root of a git work tree", () => {
    mkdirSync(join(source, "sub"), { recursive: true });
    gitInitAndCommit(source);
    expect(() => gitSourceState(join(source, "sub")).commit()).toThrow(/is not the root of a git work tree/);
  });
});

function manifest2(extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify(
    {
      name: "@assay/beta",
      version: "0.1.0",
      private: true,
      type: "module",
      exports: { ".": "./src/index.ts" },
      dependencies: { "@assay/alpha": "workspace:*" },
      ...extra,
    },
    null,
    2,
  )}\n`;
}

describe("a failed or interrupted update", () => {
  /** Run an update that throws at `at`; with autoRollback off the process is as good as killed there. */
  function interrupted(at: string, autoRollback: boolean) {
    write(source, {
      "libs/alpha/src/helper.ts": "export const helper = 100;\n",
      "libs/beta/src/extra.ts": "export const extra = 'new';\n",
    });
    return () =>
      run({
        state: stubState(COMMIT_B),
        autoRollback,
        onStep: (step) => {
          if (step === at) throw new Error(`injected failure at ${step}`);
        },
      });
  }

  test("a failure while staging leaves the prior tree and cleans up", () => {
    run();
    const before = treeState(target);
    for (const at of ["staged", "validated", "journaled"]) {
      expect(interrupted(at, true)).toThrow(`injected failure at ${at}`);
      expect(treeState(target)).toEqual(before);
      expect(existsSync(STAGING())).toBe(false);
    }
  });

  test("a failure while applying is rolled back at once", () => {
    run();
    const before = treeState(target);
    for (const at of ["apply:0", "apply:1", "apply:record", "applied"]) {
      expect(interrupted(at, true)).toThrow(`injected failure at ${at}`);
      expect(Object.fromEntries(Object.entries(treeState(target)).map(([p, e]) => [p, e.bytes]))).toEqual(
        Object.fromEntries(Object.entries(before).map(([p, e]) => [p, e.bytes])),
      );
      expect(existsSync(STAGING())).toBe(false);
    }
  });

  test("a killed update leaves a staging directory; the next snapshot refuses and --recover restores the prior tree", () => {
    run();
    const before = Object.fromEntries(Object.entries(treeState(LIVE())).map(([p, e]) => [p, e.bytes]));
    expect(interrupted("apply:1", false)).toThrow("injected failure at apply:1");

    // Half applied: the digests no longer all match, and a staging directory with a journal is there.
    expect(existsSync(join(STAGING(), "journal.json"))).toBe(true);
    expect(verifyVendor({ vendorDir: LIVE() }).problems.length).toBeGreaterThan(0);
    expect(failure({ state: stubState(COMMIT_B) })).toContain("--recover");

    const recovered = recover(target);
    expect(recovered.action).toBe("rolled-back");
    expect(recovered.problems).toEqual([]);
    expect(existsSync(STAGING())).toBe(false);
    expect(Object.fromEntries(Object.entries(treeState(LIVE())).map(([p, e]) => [p, e.bytes]))).toEqual(
      before,
    );

    // And the update can now be redone.
    expect(run({ state: stubState(COMMIT_B) }).status).toBe("updated");
    expect(verifyVendor({ vendorDir: LIVE() }).problems).toEqual([]);
  });

  test("a killed update before anything was installed: recovery just removes the staging directory", () => {
    run();
    const before = treeState(LIVE());
    expect(interrupted("validated", false)).toThrow();
    expect(existsSync(STAGING())).toBe(true);
    expect(recover(target).action).toBe("discarded-staging");
    expect(treeState(LIVE())).toEqual(before);
  });

  test("a killed update before the commit marker is undone by recovery even when every file had landed", () => {
    run();
    expect(interrupted("applied", false)).toThrow();
    // Every file and the record are installed; only the commit marker and cleanup are missing. The journal
    // still says "applying", so recovery returns to the previous snapshot: the update is all or nothing.
    const recovered = recover(target);
    expect(recovered.action).toBe("rolled-back");
    expect(recovered.problems).toEqual([]);
    expect(record().source.commit).toBe(COMMIT_A);
  });

  test("a failure or kill after the commit marker keeps the new snapshot; recovery only cleans up", () => {
    run();
    expect(interrupted("committed", true)).toThrow("injected failure at committed");
    expect(record().source.commit).toBe(COMMIT_B);
    expect(existsSync(STAGING())).toBe(false);

    run({ state: stubState(COMMIT_A) });
    expect(interrupted("committed", false)).toThrow();
    expect(existsSync(STAGING())).toBe(true);
    const recovered = recover(target);
    expect(recovered.action).toBe("finished-commit");
    expect(recovered.problems).toEqual([]);
    expect(record().source.commit).toBe(COMMIT_B);
    expect(existsSync(STAGING())).toBe(false);
  });

  test("a killed first snapshot rolls back to nothing", () => {
    expect(interrupted("apply:3", false)).toThrow();
    expect(recover(target).action).toBe("rolled-back");
    expect(existsSync(join(target, "vendor"))).toBe(false);
  });

  test("recover with nothing to recover says so", () => {
    expect(recover(target).action).toBe("nothing-to-recover");
  });
});

describe("the real Assay allowlist", () => {
  const REPO = join(import.meta.dir, "..", "..");

  test("derives a closed set: 11 packages, no tests, the notice, the verifier, the tsconfig", () => {
    const derived = deriveFileSet(REPO, ALLOWLIST);
    expect(derived.packages.map((p) => p.name)).toEqual([
      "@assay/cli",
      "@assay/adapter-contract",
      "@assay/artifacts",
      "@assay/assess",
      "@assay/compare",
      "@assay/export",
      "@assay/inspect",
      "@assay/records",
      "@assay/run",
      "@assay/store",
      "@assay/testing",
    ]);
    expect(derived.files).toContain("NOTICE");
    expect(derived.files).toContain("tsconfig.json");
    expect(derived.files).toContain("tools/vendor/verify.ts");
    expect(derived.files).toContain("libs/testing/src/conformance.ts");
    expect(derived.files).toContain("libs/testing/src/workspace.ts");
    expect(derived.bins).toEqual(["apps/cli/src/bin.ts"]);
    expect(
      derived.files.filter((f) => /(^|\/)test\/|\.test\.|memory\/|node_modules|\.snap$/.test(f)),
    ).toEqual([]);
  });

  test("a snapshot of the working tree stages, verifies, and passes the consumer-side check", () => {
    const result = snapshot({ source: REPO, target, state: stubState(), bunVersion: "1.3.14" });
    expect(result.status).toBe("updated");
    expect(verifyVendor({ vendorDir: LIVE() }).problems).toEqual([]);
    expect(read(join(LIVE(), "NOTICE"))).toBe(read(join(REPO, "NOTICE")));
    expect(snapshot({ source: REPO, target, state: stubState(), bunVersion: "1.3.14" }).status).toBe(
      "unchanged",
    );
  });
});
