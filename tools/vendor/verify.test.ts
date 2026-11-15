import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SYNTHETIC, COMMIT_A, manifest, stubState, syntheticFiles, write } from "./testkit";
import { snapshot } from "./snapshot";
import { parseUpstream, verifyVendor } from "./verify";

// The consumer side: a repository holding only vendor/assay and its own packages, checked by the verifier
// that ships inside the snapshot, run as a separate Bun process with no Assay checkout anywhere near.

let scratch: string;
let consumer: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "assay-verify-"));
  const upstream = join(scratch, "upstream");
  consumer = join(scratch, "consumer");
  write(upstream, syntheticFiles());
  mkdirSync(consumer, { recursive: true });
  snapshot({
    source: upstream,
    target: consumer,
    allowlist: SYNTHETIC,
    state: stubState(),
    bunVersion: "1.3.14",
  });
  rmSync(upstream, { recursive: true, force: true });
  write(consumer, {
    "package.json": JSON.stringify({
      name: "consumer",
      private: true,
      workspaces: ["vendor/assay/libs/*", "vendor/assay/apps/*", "libs/*"],
      devDependencies: { "@assay/tool": "workspace:*" },
    }),
    "libs/adapter/package.json": JSON.stringify({
      name: "adapter",
      private: true,
      dependencies: { "@assay/alpha": "workspace:*" },
    }),
  });
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const VERIFIER = () => join(consumer, "vendor", "assay", "tools", "vendor", "verify.ts");
const vendorDir = () => join(consumer, "vendor", "assay");

function cli(...args: string[]) {
  const result = Bun.spawnSync(["bun", VERIFIER(), ...args], {
    cwd: consumer,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

const kinds = (root = consumer) => verifyVendor({ vendorDir: vendorDir(), root }).problems.map((p) => p.kind);
const messages = (root = consumer) =>
  verifyVendor({ vendorDir: vendorDir(), root })
    .problems.map((p) => p.message)
    .join("\n");

describe("the verifier run from the consumer", () => {
  test("passes on a clean snapshot, with no Assay checkout, from any working directory", () => {
    const result = cli();
    expect(result.code).toBe(0);
    expect(result.out).toContain("vendor/assay verified: 13 files match UPSTREAM.json");
    const elsewhere = Bun.spawnSync(["bun", VERIFIER()], { cwd: scratch, stdout: "pipe", stderr: "pipe" });
    expect(elsewhere.exitCode).toBe(0);
  });

  test("reports a changed file, exits non-zero with a clear message", () => {
    write(vendorDir(), { "libs/alpha/src/index.ts": "export const alpha = 'edited';\n" });
    const result = cli();
    expect(result.code).toBe(1);
    expect(result.err).toContain("[changed] libs/alpha/src/index.ts differs from its recorded digest");
    expect(result.err).toContain("vendor verification failed with 1 problem(s)");
  });

  test("reports a missing file and an unexpected extra file", () => {
    rmSync(join(vendorDir(), "NOTICE"));
    write(vendorDir(), {
      "libs/alpha/src/stray.ts": "export {};\n",
      "libs/alpha/node_modules/dep/index.js": "x\n",
    });
    const result = cli();
    expect(result.code).toBe(1);
    expect(result.err).toContain("[missing] NOTICE is recorded in UPSTREAM.json but missing");
    expect(result.err).toContain("[unexpected] libs/alpha/src/stray.ts is not recorded in UPSTREAM.json");
    expect(result.err).not.toContain("node_modules");
  });

  test("reports a non-local @assay/* dependency in a package given on the command line", () => {
    write(consumer, {
      "elsewhere/package.json": JSON.stringify({ name: "x", dependencies: { "@assay/alpha": "^0.1.0" } }),
    });
    expect(cli().code).toBe(0);
    const result = cli("elsewhere");
    expect(result.code).toBe(1);
    expect(result.err).toContain('dependencies.@assay/alpha is "^0.1.0"; it must be "workspace:*"');
  });

  test("a missing or unreadable record is reported, not crashed on", () => {
    rmSync(join(vendorDir(), "UPSTREAM.json"));
    const result = cli();
    expect(result.code).toBe(1);
    expect(result.err).toContain("not a vendored Assay snapshot");
    expect(cli("--nope").code).toBe(2);
  });
});

describe("dependency closure and resolution", () => {
  test("a consumer package with a range, a file: path, or a package outside the snapshot is flagged", () => {
    write(consumer, {
      "libs/adapter/package.json": JSON.stringify({
        name: "adapter",
        dependencies: {
          "@assay/alpha": "^0.1.0",
          "@assay/beta": "file:../../../assay/libs/beta",
          "@assay/ghost": "workspace:*",
        },
      }),
    });
    const text = messages();
    expect(text).toContain('dependencies.@assay/alpha is "^0.1.0"');
    expect(text).toContain('dependencies.@assay/beta is "file:../../../assay/libs/beta"');
    expect(text).toContain("@assay/ghost is not a package of the vendored snapshot");
  });

  test("a vendored manifest edited to a range is caught by both the digest and the closure check", () => {
    write(vendorDir(), {
      "libs/beta/package.json": manifest("@assay/beta", {
        exports: { ".": "./src/index.ts", "./extra": "./src/extra.ts" },
        dependencies: { "@assay/alpha": "^0.1.0" },
      }),
    });
    expect(kinds()).toEqual(expect.arrayContaining(["changed", "dependency"]));
  });

  test("workspaces that do not register the vendor tree, or a shadowing package, are flagged", () => {
    write(consumer, { "package.json": JSON.stringify({ name: "consumer", workspaces: ["libs/*"] }) });
    expect(messages()).toContain('"workspaces" do not match @assay/tool, @assay/alpha, @assay/beta');
    write(consumer, {
      "package.json": JSON.stringify({
        name: "consumer",
        workspaces: ["vendor/assay/libs/*", "vendor/assay/apps/*", "libs/*"],
      }),
      "libs/shadow/package.json": JSON.stringify({ name: "@assay/alpha", version: "9.9.9" }),
    });
    expect(messages()).toContain("workspace package @assay/alpha at libs/shadow is outside vendor/assay");
  });

  test("a repository root without a package.json is reported once", () => {
    rmSync(join(consumer, "package.json"));
    expect(messages()).toContain("the repository root package.json: package.json does not exist");
    expect(kinds()).toEqual(["resolution"]);
  });

  test("overrides and resolutions that redirect @assay/* are flagged", () => {
    write(consumer, {
      "package.json": JSON.stringify({
        name: "consumer",
        workspaces: ["vendor/assay/libs/*", "vendor/assay/apps/*"],
        overrides: { "@assay/alpha": "npm:@assay/alpha@1" },
      }),
    });
    expect(messages()).toContain("overrides redirects an @assay/* package");
  });

  test("installed @assay/* links must point into vendor/assay", () => {
    const scope = join(consumer, "node_modules", "@assay");
    mkdirSync(scope, { recursive: true });
    symlinkSync(join(vendorDir(), "libs", "alpha"), join(scope, "alpha"));
    expect(kinds()).toEqual([]);

    mkdirSync(join(scratch, "outside", "beta"), { recursive: true });
    symlinkSync(join(scratch, "outside", "beta"), join(scope, "beta"));
    symlinkSync(join(scratch, "does-not-exist"), join(scope, "ghost"));
    mkdirSync(join(scope, "copied"));
    const text = messages();
    expect(text).toContain("node_modules/@assay/beta resolves to a path outside this repository");
    expect(text).toContain("node_modules/@assay/ghost is a dangling link");
    expect(text).toContain("node_modules/@assay/copied is an installed copy");
    expect(cli().code).toBe(1);
  });

  test("links inside a workspace package's own node_modules are checked too", () => {
    const scope = join(consumer, "vendor", "assay", "libs", "beta", "node_modules", "@assay");
    mkdirSync(scope, { recursive: true });
    symlinkSync(join(consumer, "libs", "adapter"), join(scope, "alpha"));
    expect(messages()).toContain(
      "vendor/assay/libs/beta/node_modules/@assay/alpha resolves to libs/adapter, not into vendor/assay",
    );
  });
});

describe("workspace globs as a consumer writes them", () => {
  const rootWith = (workspaces: unknown) =>
    write(consumer, { "package.json": JSON.stringify({ name: "consumer", private: true, workspaces }) });
  const adapterDep = (deps: Record<string, string>) =>
    write(consumer, { "libs/adapter/package.json": JSON.stringify({ name: "adapter", dependencies: deps }) });

  test("a leading ./ or a trailing / does not stop the vendor tree being recognized", () => {
    for (const workspaces of [
      ["./vendor/assay/libs/*", "./vendor/assay/apps/*", "./libs/*"],
      ["vendor/assay/libs/*/", "vendor/assay/apps/*/", "libs/*/"],
      ["././vendor/assay/libs/*", ".//vendor/assay/apps/*"],
      { packages: ["./vendor/assay/libs/*", "./vendor/assay/apps/*"] },
    ]) {
      rootWith(workspaces);
      expect(messages()).not.toContain('"workspaces" do not match');
    }
  });

  test("an unregistered vendor tree is still flagged however the globs are spelled", () => {
    rootWith(["./libs/*", "./apps/*/"]);
    expect(messages()).toContain('"workspaces" do not match @assay/tool, @assay/alpha, @assay/beta');
  });

  test("a consumer package under ./libs/* is checked", () => {
    rootWith(["./vendor/assay/libs/*", "./vendor/assay/apps/*", "./libs/*"]);
    adapterDep({ "@assay/alpha": "^1.0.0" });
    expect(messages()).toContain('libs/adapter/package.json: dependencies.@assay/alpha is "^1.0.0"');
  });

  test("negation patterns apply to the normalized path", () => {
    adapterDep({ "@assay/alpha": "^1.0.0" });
    for (const exclude of ["!./libs/adapter", "!libs/adapter/", "!./libs/adapter/"]) {
      rootWith(["./vendor/assay/libs/*", "./vendor/assay/apps/*", "./libs/*", exclude]);
      expect(messages()).not.toContain("libs/adapter/package.json");
    }
    // Excluding a vendored package unregisters it.
    rootWith(["./vendor/assay/libs/*", "./vendor/assay/apps/*", "!./vendor/assay/libs/beta/"]);
    expect(messages()).toContain('"workspaces" do not match @assay/beta');
  });
});

describe("dependency specs that reach Assay under another name", () => {
  const adapter = (field: string, deps: Record<string, string>) =>
    write(consumer, { "libs/adapter/package.json": JSON.stringify({ name: "adapter", [field]: deps }) });

  test("an alias, a URL, a git ref or a link naming an @assay/* package is flagged in every dependency field", () => {
    for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
      adapter(field, {
        store: "npm:@assay/store@0.1.0",
        other: "https://registry.example.invalid/@assay/store/-/store-0.1.0.tgz",
        gitty: "git+https://example.invalid/x/@assay/store.git#v1",
        linked: "link:../../node_modules/@assay/store",
      });
      const text = messages();
      for (const key of ["store", "other", "gitty", "linked"]) {
        expect(text).toContain(`libs/adapter/package.json: ${field}.${key} is`);
      }
      expect(text).toContain("refers to an @assay/* package under another name");
    }
  });

  test("an alias in a vendored manifest is flagged too", () => {
    write(vendorDir(), {
      "libs/beta/package.json": manifest("@assay/beta", {
        exports: { ".": "./src/index.ts", "./extra": "./src/extra.ts" },
        dependencies: { "@assay/alpha": "workspace:*", store: "npm:@assay/store@0.1.0" },
      }),
    });
    expect(messages()).toContain("libs/beta/package.json: dependencies.store is");
  });

  test("a link: or file: path that leaves the repository is flagged; one inside is not", () => {
    adapter("dependencies", {
      outside: "link:../../../elsewhere",
      tarball: "file:../../../pkg.tgz",
      absolute: "file:/usr/local/pkg",
      home: "link:~/code/pkg",
      bare: "../../../sibling",
      inside: "link:../../tools/local",
      packed: "file:./vendor.tgz",
      range: "~1.2.3",
      ok: "^2.0.0",
    });
    const text = messages();
    for (const key of ["outside", "tarball", "absolute", "home", "bare"]) {
      expect(text).toContain(`dependencies.${key} is`);
    }
    for (const key of ["inside", "packed", "range", "ok"])
      expect(text).not.toContain(`dependencies.${key} is`);
    expect(text).toContain("outside the repository");
  });

  test("the command line reports it", () => {
    adapter("dependencies", { store: "npm:@assay/store@0.1.0" });
    const result = cli();
    expect(result.code).toBe(1);
    expect(result.err).toContain("[dependency] libs/adapter/package.json: dependencies.store is");
  });
});

describe("the record is a dictionary, not an object with inherited keys", () => {
  const good = () => JSON.parse(require("node:fs").readFileSync(join(vendorDir(), "UPSTREAM.json"), "utf8"));
  const digest = "0".repeat(64);

  test("a transformation or generated entry cannot lean on Object.prototype keys", () => {
    for (const path of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
      const record = {
        ...good(),
        transformations: [{ path, upstreamSha256: digest, sha256: digest, reason: "x" }],
      };
      expect(() => parseUpstream(JSON.stringify(record))).toThrow(/transformations entry/);
    }
  });

  test("a generated entry named like a prototype key is a plain path, listed once", () => {
    for (const path of ["toString", "constructor", "__proto__"]) {
      const base = good();
      const record = {
        ...base,
        generated: { ...base.generated, [path]: { sha256: digest, parameters: {} } },
        owned: [...base.owned, path].sort(),
      };
      expect(Object.keys(parseUpstream(JSON.stringify(record)).generated)).toContain(path);
      // Listed in files as well, it is a duplicate.
      const both = { ...record, files: { ...base.files, [path]: digest } };
      expect(() => parseUpstream(JSON.stringify(both))).toThrow(/also listed in files/);
    }
  });

  test("a transformation of a file that really is in files is accepted", () => {
    const base = good();
    const path = Object.keys(base.files)[0];
    const record = {
      ...base,
      transformations: [{ path, upstreamSha256: digest, sha256: digest, reason: "x" }],
    };
    expect(parseUpstream(JSON.stringify(record)).transformations.length).toBe(1);
  });
});

describe("the record", () => {
  test("rejects an unsafe path, so an update can never be steered outside the owned tree", () => {
    const good = JSON.parse(require("node:fs").readFileSync(join(vendorDir(), "UPSTREAM.json"), "utf8"));
    for (const bad of ["../escape.ts", "/abs.ts", "a/../../b.ts", "libs/node_modules/x.ts"]) {
      const record = { ...good, files: { ...good.files, [bad]: "0".repeat(64) } };
      expect(() => parseUpstream(JSON.stringify(record))).toThrow(/unsafe path/);
    }
    expect(good.source.commit).toBe(COMMIT_A);
  });

  test("rejects an owned list that is not the union of files and generated", () => {
    const good = JSON.parse(require("node:fs").readFileSync(join(vendorDir(), "UPSTREAM.json"), "utf8"));
    expect(() => parseUpstream(JSON.stringify({ ...good, owned: good.owned.slice(1) }))).toThrow(
      /owned is not the sorted union/,
    );
  });
});
