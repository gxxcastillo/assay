#!/usr/bin/env bun
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  assayAncestors,
  containmentProblems,
  declaredAssayDependencies,
  importIdempotenceProblems,
  installedAssayEntries,
  isInsideOrSame,
  lockfileProblems,
  resolutionProblems,
  trackedNodeModules,
  validateProblems,
  workspacePackageDirs,
} from "./prove-checks";
import type { ImportCounts, ResolutionRow } from "./prove-checks";

// Proof that a vendored snapshot installs and works in an isolated, disposable consumer repository.
//
//   bun tools/vendor/prove-install.ts [--work-root <dir>] [--source <assay checkout>] [--keep]
//
// It builds a synthetic consumer (a git repository with a root manifest, a consumer-owned adapter package,
// a tsconfig, and an Assay project configuration), makes `vendor/assay/` with the real snapshot command from
// the Assay checkout's HEAD, and installs with an empty package cache and no global Bun state. It then
// checks every `@assay/*` resolution, a frozen install from the lockfile it generated, adapter conformance,
// the type check, the CLI from the consumer and from another working directory, and the shipped verifier.
// Finally it clones the consumer and repeats the frozen install from the committed files alone.
//
// It needs the network, only for `bun install` to fetch ordinary third-party development dependencies, so it
// is not part of `bun run check` or `bun test`. It uses synthetic data, temporary store paths, and a work
// directory it deletes on success. It never reads or writes the default store of any project.

const ASSAY = resolve(import.meta.dir, "..", "..");
const BUN = process.execPath;

interface Outcome {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
  readonly seconds: number;
}

interface Ran {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

const outcomes: Outcome[] = [];
const measurements: string[] = [];

function parseArgs(argv: readonly string[]): { workRoot: string; source: string; keep: boolean } {
  let workRoot = tmpdir();
  let source = ASSAY;
  let keep = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--work-root" || arg === "--source") {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      if (arg === "--work-root") workRoot = resolve(value);
      else source = resolve(value);
    } else if (arg === "--keep") keep = true;
    else throw new Error(`unknown argument ${String(arg)}`);
  }
  return { workRoot, source, keep };
}

const args = parseArgs(process.argv.slice(2));
const BUN_VERSION = Bun.spawnSync([BUN, "--version"]).stdout.toString().trim();
mkdirSync(args.workRoot, { recursive: true });
const WORK = realpathSync(mkdtempSync(join(args.workRoot, "prove-install-")));

const HOME = join(WORK, "home");
const BUN_INSTALL = join(WORK, "bun-install");
const TMP = join(WORK, "tmp");
const XDG_DATA = join(WORK, "xdg-data");
const CACHE_ONE = join(WORK, "cache-one");
const CACHE_TWO = join(WORK, "cache-two");
const OUTSIDE = join(WORK, "elsewhere");
const SCRATCH_STORE = join(WORK, "store", "scratch.sqlite");
const CONSUMER = join(WORK, "consumer");
const FRESH = join(WORK, "fresh");
for (const dir of [HOME, BUN_INSTALL, TMP, XDG_DATA, CACHE_ONE, CACHE_TWO, OUTSIDE, join(WORK, "store")]) {
  mkdirSync(dir, { recursive: true });
}

/** An environment that holds nothing of the real user's: no Bun home, cache, links, or Assay variables. */
function isolatedEnv(cache: string): Record<string, string> {
  return {
    PATH: `${dirname(BUN)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME,
    BUN_INSTALL,
    BUN_INSTALL_CACHE_DIR: cache,
    BUN_TMPDIR: TMP,
    TMPDIR: TMP,
    XDG_DATA_HOME: XDG_DATA,
    XDG_CACHE_HOME: join(HOME, ".cache"),
    XDG_CONFIG_HOME: join(HOME, ".config"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    NO_COLOR: "1",
    CI: "1",
  };
}

let cacheInUse = CACHE_ONE;
function sh(cmd: readonly string[], cwd: string, extraEnv: Record<string, string> = {}): Ran {
  const result = Bun.spawnSync([...cmd], {
    cwd,
    env: { ...isolatedEnv(cacheInUse), ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

function git(cwd: string, ...rest: string[]): Ran {
  return sh(
    [
      "git",
      "-c",
      "user.name=prove",
      "-c",
      "user.email=prove@example.invalid",
      "-c",
      "commit.gpgsign=false",
      ...rest,
    ],
    cwd,
  );
}

function must(ran: Ran, what: string): Ran {
  if (ran.code !== 0) throw new Error(`${what} exited ${ran.code}:\n${tail(ran.out + ran.err)}`);
  return ran;
}

function tail(text: string, lines = 25): string {
  return text.trimEnd().split("\n").slice(-lines).join("\n");
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function step(name: string, body: () => string | undefined): void {
  const started = performance.now();
  let ok = true;
  let detail = "";
  try {
    detail = body() ?? "";
  } catch (error) {
    ok = false;
    detail = error instanceof Error ? error.message : String(error);
  }
  const seconds = (performance.now() - started) / 1000;
  outcomes.push({ name, ok, detail, seconds });
  const first = detail.split("\n")[0] ?? "";
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} (${seconds.toFixed(1)}s)${first === "" ? "" : `: ${first}`}`);
  if (!ok) for (const line of detail.split("\n").slice(1)) console.log(`      ${line}`);
}

function walkFiles(dir: string, skip: (name: string) => boolean = () => false): string[] {
  const out: string[] = [];
  const visit = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (skip(entry.name)) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push(full);
    }
  };
  visit(dir);
  return out;
}

function sizeOf(dir: string, skip?: (name: string) => boolean): { files: number; bytes: number } {
  let bytes = 0;
  const files = walkFiles(dir, skip);
  for (const file of files) bytes += lstatSync(file).size;
  return { files: files.length, bytes };
}

const mb = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

const ASSAY_PACKAGES = [
  "adapter-contract",
  "artifacts",
  "assess",
  "cli",
  "compare",
  "export",
  "inspect",
  "records",
  "run",
  "store",
  "testing",
];

function scaffoldConsumer(): void {
  const assayManifest = JSON.parse(readFileSync(join(ASSAY, "package.json"), "utf8")) as {
    devDependencies: Record<string, string>;
  };
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(CONSUMER, path)), { recursive: true });
    writeFileSync(join(CONSUMER, path), content);
  };
  const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

  write(
    "package.json",
    json({
      name: "synthetic-consumer",
      private: true,
      type: "module",
      workspaces: ["vendor/assay/libs/*", "vendor/assay/apps/*", "libs/*"],
      scripts: {
        assay: "bun vendor/assay/apps/cli/src/bin.ts",
        "vendor:verify": "bun vendor/assay/tools/vendor/verify.ts",
        typecheck: "tsc --noEmit -p tsconfig.json",
        test: "bun test libs",
        validate: "bun run vendor:verify && bun run typecheck && bun run test",
      },
      devDependencies: {
        "@assay/cli": "workspace:*",
        "@types/bun": assayManifest.devDependencies["@types/bun"],
        typescript: assayManifest.devDependencies.typescript,
      },
    }),
  );
  write(".gitignore", "node_modules/\n");
  write(
    "tsconfig.json",
    json({
      extends: "./vendor/assay/tsconfig.json",
      include: [
        "libs/**/*.ts",
        "vendor/assay/apps/**/*.ts",
        "vendor/assay/libs/**/*.ts",
        "vendor/assay/tools/**/*.ts",
      ],
      exclude: ["**/node_modules"],
    }),
  );
  write(
    "assay.config.json",
    json({
      version: 1,
      project: "synthetic-consumer",
      adapter: {
        module: "./libs/assay-adapter/src/adapter.ts",
        export: "createAdapter",
        options: { suite: "answers" },
      },
      sources: [],
    }),
  );
  write(
    "libs/assay-adapter/package.json",
    json({
      name: "@synthetic/assay-adapter",
      version: "0.0.0",
      private: true,
      type: "module",
      exports: { ".": "./src/adapter.ts" },
      dependencies: {
        "@assay/adapter-contract": "workspace:*",
        "@assay/records": "workspace:*",
        "@assay/testing": "workspace:*",
      },
    }),
  );
  write(
    "libs/assay-adapter/src/adapter.ts",
    `// Consumer-owned. A real project reads its own source format here; this synthetic one reuses the testing
// package's reference adapter as it is (its records name the adapter, so a copy under another name would fail
// conformance), so the proof exercises the consumer's wiring (a module the project configuration names, a
// factory that takes options, the contract and conformance imports), not new parsing code.
import { defineAdapter } from "@assay/adapter-contract";
import type { Adapter } from "@assay/adapter-contract";
import { referenceAdapter } from "@assay/testing";

export interface AdapterOptions {
  readonly suite?: string;
}

export function createAdapter(_options: AdapterOptions = {}): Adapter {
  return defineAdapter({ ...referenceAdapter });
}

export const adapter: Adapter = createAdapter();
`,
  );
  write(
    "libs/assay-adapter/test/conformance.test.ts",
    `import { referenceFixtures } from "@assay/testing";
import { registerConformance } from "@assay/testing/conformance";
import { adapter } from "../src/adapter";

registerConformance(adapter, referenceFixtures);
`,
  );
  write(
    "libs/assay-adapter/scripts/make-source.ts",
    `// Writes an invented source run (never real evidence) under the directory given, and prints where.
import { reviewedRun } from "@assay/testing";

const directory = process.argv[2];
if (directory === undefined) throw new Error("usage: make-source.ts <empty directory>");
const built = reviewedRun(directory);
console.log(JSON.stringify({ location: built.location, runId: built.runId }));
`,
  );
}

const state: { source?: { location: string; runId: string }; lockBefore?: string; commit?: string } = {};

console.log(`prove-install: work directory ${WORK}`);
console.log(`prove-install: Assay checkout ${args.source}, Bun ${BUN} ${BUN_VERSION}`);

step("isolated environment, no adjacent Assay", () => {
  check(readdirSync(CACHE_ONE).length === 0, "the package cache is not empty");
  check(
    walkFiles(HOME).length + walkFiles(BUN_INSTALL).length === 0,
    "the isolated Bun or home directory is not empty",
  );
  check(!isInsideOrSame(args.source, CONSUMER), "the consumer is inside the Assay tree");
  const ancestors = assayAncestors(WORK);
  check(ancestors.length === 0, `an Assay package is reachable above the consumer: ${ancestors.join("; ")}`);
  return `empty cache ${CACHE_ONE}, HOME and BUN_INSTALL under the work directory, no Assay package above ${WORK}`;
});

step("scaffold the synthetic consumer", () => {
  scaffoldConsumer();
  must(git(CONSUMER, "init", "-q", "-b", "main"), "git init");
  return "package.json, tsconfig.json, assay.config.json, libs/assay-adapter (consumer-owned)";
});

step("snapshot: dry run, then the real thing, then again", () => {
  const snapshot = (...extra: string[]): Ran =>
    sh(
      [
        BUN,
        join(args.source, "tools/vendor/main.ts"),
        "--source",
        args.source,
        "--target",
        CONSUMER,
        ...extra,
      ],
      WORK,
    );
  const head = must(git(args.source, "rev-parse", "HEAD"), "git rev-parse").out.trim();
  const dry = must(snapshot("--dry-run", "--bun-version", BUN_VERSION), "dry run");
  check(dry.out.includes("would update"), `dry run did not report an update: ${dry.out}`);
  check(!existsSync(join(CONSUMER, "vendor")), "the dry run wrote files");
  const first = must(snapshot("--bun-version", BUN_VERSION), "snapshot");
  check(first.out.includes("vendor/assay updated"), `unexpected output: ${first.out}`);
  const record = JSON.parse(readFileSync(join(CONSUMER, "vendor/assay/UPSTREAM.json"), "utf8")) as {
    source: { commit: string };
    owned: string[];
    packages: unknown[];
  };
  check(record.source.commit === head, `recorded commit ${record.source.commit} is not HEAD ${head}`);
  const again = must(snapshot("--bun-version", BUN_VERSION), "second snapshot");
  check(again.out.includes("unchanged"), `a repeat was not a no-op: ${again.out}`);
  const total = sizeOf(join(CONSUMER, "vendor/assay"));
  measurements.push(
    `vendor/assay: ${total.files} files, ${mb(total.bytes)}; ${record.packages.length} packages, ${record.owned.length} owned files`,
  );
  return `${record.packages.length} packages, ${record.owned.length} owned files at ${head.slice(0, 12)}; a repeat is unchanged`;
});

step("bun install with an empty cache generates the lockfile", () => {
  check(readdirSync(CACHE_ONE).length === 0, "the cache is not empty before install");
  const started = performance.now();
  const ran = must(sh([BUN, "install"], CONSUMER), "bun install");
  const seconds = (performance.now() - started) / 1000;
  check(existsSync(join(CONSUMER, "bun.lock")), "bun install wrote no bun.lock");
  check(readdirSync(CACHE_ONE).length > 0, "the cache is still empty: nothing was fetched through it");
  const modules = sizeOf(join(CONSUMER, "node_modules"));
  measurements.push(
    `bun install (empty cache): ${seconds.toFixed(1)}s; root node_modules ${modules.files} files, ${mb(modules.bytes)}`,
  );
  const lock = readFileSync(join(CONSUMER, "bun.lock"), "utf8");
  state.lockBefore = lock;
  const { problems, mentions } = lockfileProblems(lock);
  check(mentions > 0, "bun.lock never mentions @assay/*");
  check(problems.length === 0, problems.join("\n"));
  return `${tail(ran.out, 1)}; bun.lock mentions @assay/* ${mentions} times, every one a vendor/assay workspace`;
});

step("no global links or registry state", () => {
  const stray = [...walkFiles(BUN_INSTALL), ...walkFiles(HOME)].filter((p) => p.includes("@assay"));
  check(stray.length === 0, `found @assay under isolated global state: ${stray.join(", ")}`);
  const links = sh([BUN, "pm", "ls", "-g"], CONSUMER);
  check(!links.out.includes("@assay"), `bun pm ls -g mentions @assay:\n${links.out}`);
  return "no @assay anywhere under the isolated HOME and BUN_INSTALL; bun pm ls -g shows none";
});

function resolutionStep(root: string, cache: string): string {
  cacheInUse = cache;
  const repoReal = realpathSync(root);
  const packageDirs = workspacePackageDirs(root);
  const { entries, broken } = installedAssayEntries(root, packageDirs);
  check(broken.length === 0, broken.join("\n"));
  const roots = entries.filter((e) => e.link.startsWith("node_modules/"));
  // Bun links a workspace package's dependencies in that package's own node_modules, not at the root: the
  // root holds only what the root manifest names (the CLI).
  check(
    roots.some((e) => e.link === "node_modules/@assay/cli"),
    "node_modules/@assay/cli is missing at the root",
  );
  for (const name of ASSAY_PACKAGES) {
    check(
      entries.some((e) => e.link.endsWith(`node_modules/@assay/${name}`)),
      `no node_modules/@assay/${name} link exists anywhere in the consumer`,
    );
  }
  const problems = containmentProblems(repoReal, entries);
  check(problems.length === 0, problems.join("\n"));

  // What the runtime resolves: every workspace package, for each @assay/* it declares, must resolve it.
  const declared = packageDirs
    .map((dir) => ({ parent: join(root, dir), names: declaredAssayDependencies(root, dir) }))
    .filter((d) => d.names.length > 0);
  const probe = join(WORK, "probe.ts");
  writeFileSync(
    probe,
    `const asked = JSON.parse(process.argv[2] ?? "[]") as { parent: string; names: string[] }[];
const out: string[] = [];
for (const { parent, names } of asked) {
  for (const name of names) {
    try {
      out.push(parent + "\\t" + name + "\\t" + Bun.resolveSync(name, parent));
    } catch (error) {
      out.push(parent + "\\t" + name + "\\tUNRESOLVED " + (error as Error).message.split("\\n")[0]);
    }
  }
}
console.log(out.join("\\n"));
`,
  );
  const resolved = must(sh([BUN, probe, JSON.stringify(declared)], root), "resolution probe");
  const rows: ResolutionRow[] = resolved.out
    .trim()
    .split("\n")
    .map((line) => {
      const [parent = "", spec = "", result = "UNRESOLVED (no output)"] = line.split("\t");
      return { parent, spec, result };
    });
  const expected = declared.reduce((sum, d) => sum + d.names.length, 0);
  check(rows.length === expected, `the probe reported ${rows.length} resolutions, expected ${expected}`);
  const bad = resolutionProblems(repoReal, rows);
  check(bad.length === 0, bad.join("\n"));
  const ls = must(sh([BUN, "pm", "ls", "--all"], root), "bun pm ls");
  const assayLines = ls.out.split("\n").filter((l) => l.includes("@assay/"));
  check(assayLines.length > 0, "bun pm ls --all lists no @assay/* package");
  const external = assayLines.filter((l) => /npm:|https?:|file:|link:/.test(l));
  check(external.length === 0, `bun pm ls shows a non-workspace source:\n${external.join("\n")}`);
  return `${entries.length} node_modules/@assay entries in ${packageDirs.length} workspace packages (${roots.length} at the root), all real paths inside vendor/assay; ${rows.length} declared dependencies of ${declared.length} workspace packages all resolve inside it; bun pm ls lists ${assayLines.length} @assay lines`;
}

step("every @assay/* resolution stays inside the consumer", () => resolutionStep(CONSUMER, CACHE_ONE));

step("frozen install from the generated lockfile changes nothing", () => {
  // Bun links each workspace package's dependencies in that package's own node_modules: remove them all.
  const packageDirs = workspacePackageDirs(CONSUMER);
  for (const dir of packageDirs)
    rmSync(join(CONSUMER, dir, "node_modules"), { recursive: true, force: true });
  const stale = packageDirs.filter((dir) => existsSync(join(CONSUMER, dir, "node_modules")));
  check(stale.length === 0, `node_modules was not removed from: ${stale.join(", ")}`);
  const started = performance.now();
  const ran = must(sh([BUN, "install", "--frozen-lockfile"], CONSUMER), "bun install --frozen-lockfile");
  const seconds = (performance.now() - started) / 1000;
  const after = readFileSync(join(CONSUMER, "bun.lock"));
  check(
    state.lockBefore !== undefined && after.toString() === state.lockBefore,
    "bun.lock differs from the one generated by the first install",
  );
  measurements.push(`bun install --frozen-lockfile (warm cache): ${seconds.toFixed(1)}s`);
  return `${tail(ran.out, 1)}; bun.lock byte-identical (${after.length} bytes)`;
});

step("every @assay/* resolution again after the frozen install", () => resolutionStep(CONSUMER, CACHE_ONE));

step("the shipped verifier passes, from the root and from another directory", () => {
  const here = must(sh([BUN, "vendor/assay/tools/vendor/verify.ts"], CONSUMER), "verify");
  const there = must(
    sh([BUN, join(CONSUMER, "vendor/assay/tools/vendor/verify.ts"), "--root", CONSUMER], OUTSIDE),
    "verify from another directory",
  );
  const script = must(sh([BUN, "run", "vendor:verify"], CONSUMER), "bun run vendor:verify");
  return `${tail(here.out, 1)} | elsewhere: ${tail(there.out, 1)} | script: ${tail(script.out, 1)}`;
});

step("adapter conformance (the vendored suite against the consumer adapter)", () => {
  const ran = must(sh([BUN, "test", "libs"], CONSUMER), "bun test libs");
  const text = ran.out + ran.err;
  const pass = Number(/(\d+) pass/.exec(text)?.[1] ?? "0");
  const fail = Number(/(\d+) fail/.exec(text)?.[1] ?? "0");
  check(pass > 0 && fail === 0, `conformance: ${pass} pass, ${fail} fail`);
  check(
    text.includes("adapter conformance: reference"),
    "the suite did not run against the consumer adapter",
  );
  return `${pass} tests pass, ${fail} fail`;
});

step(
  "type check through the consumer's TypeScript covers the vendor tree under the vendored tsconfig",
  () => {
    const version = must(sh([BUN, "run", "tsc", "--version"], CONSUMER), "tsc --version").out.trim();
    must(sh([BUN, "run", "typecheck"], CONSUMER), "bun run typecheck");
    const listed = must(
      sh([BUN, "run", "tsc", "--noEmit", "-p", "tsconfig.json", "--listFilesOnly"], CONSUMER),
      "tsc --listFilesOnly",
    )
      .out.split("\n")
      .map((line) => line.trim());
    const record = JSON.parse(readFileSync(join(CONSUMER, "vendor/assay/UPSTREAM.json"), "utf8")) as {
      files: Record<string, string>;
    };
    const vendored = Object.keys(record.files).filter((p) => p.endsWith(".ts"));
    const missing = vendored.filter((p) => !listed.some((l) => l.endsWith(`/vendor/assay/${p}`)));
    check(
      missing.length === 0,
      `${missing.length} vendored .ts files are not type checked: ${missing.slice(0, 5).join(", ")}`,
    );
    const config = JSON.parse(
      must(sh([BUN, "run", "tsc", "-p", "tsconfig.json", "--showConfig"], CONSUMER), "tsc --showConfig").out,
    ) as {
      compilerOptions: Record<string, unknown>;
    };
    for (const option of [
      "strict",
      "noUncheckedIndexedAccess",
      "exactOptionalPropertyTypes",
      "verbatimModuleSyntax",
    ]) {
      check(
        config.compilerOptions[option] === true,
        `${option} is not on in the consumer's effective configuration`,
      );
    }
    must(
      sh([BUN, "run", "tsc", "--noEmit", "-p", "vendor/assay/tsconfig.json"], CONSUMER),
      "tsc -p vendor/assay/tsconfig.json",
    );
    return `${version}: ${vendored.length} vendored .ts files and the consumer's adapter checked, with Assay's strict options`;
  },
);

step("control: a type error in a vendored file fails the consumer's type check", () => {
  const target = join(CONSUMER, "vendor/assay/libs/records/src/index.ts");
  const original = readFileSync(target);
  try {
    writeFileSync(target, `${original.toString()}\nexport const probe: number = "not a number";\n`);
    const failing = sh([BUN, "run", "typecheck"], CONSUMER);
    check(
      failing.code !== 0 && /probe|not assignable/.test(failing.out + failing.err),
      "the type check did not fail on a vendored type error",
    );
  } finally {
    writeFileSync(target, original);
  }
  must(sh([BUN, "run", "typecheck"], CONSUMER), "typecheck after restoring");
  must(sh([BUN, "vendor/assay/tools/vendor/verify.ts"], CONSUMER), "verify after restoring");
  return "an injected type error in vendor/assay/libs/records is reported; restored, the check passes";
});

step("the CLI: help, import, list, show, from the consumer", () => {
  const help = must(sh([BUN, "run", "assay", "--help"], CONSUMER), "bun run assay --help");
  check(help.out.includes("usage:"), "bun run assay --help printed no usage");
  const bin = join(CONSUMER, "node_modules/.bin/assay");
  check(existsSync(bin), "node_modules/.bin/assay was not linked from the @assay/cli bin entry");
  const viaBin = must(sh([bin, "--help"], OUTSIDE), "node_modules/.bin/assay --help");
  check(viaBin.out.includes("usage:"), ".bin/assay --help printed no usage");

  const made = must(
    sh([BUN, "libs/assay-adapter/scripts/make-source.ts", join(WORK, "source")], CONSUMER),
    "make-source",
  );
  state.source = JSON.parse(made.out.trim().split("\n").pop() ?? "{}") as { location: string; runId: string };
  const run = (...rest: string[]): Ran =>
    sh([BUN, "run", "assay", ...rest, "--store", SCRATCH_STORE], CONSUMER);
  const counts = (ran: Ran): ImportCounts => JSON.parse(ran.out) as ImportCounts;
  const imported = must(run("import", state.source.location, "--json"), "assay import --json");
  const again = must(run("import", state.source.location, "--json"), "assay import --json again");
  const repeatProblems = importIdempotenceProblems(counts(imported), counts(again));
  check(repeatProblems.length === 0, repeatProblems.join("\n"));
  const listed = must(run("list"), "assay list");
  check(listed.out.includes(state.source.runId), `list does not show ${state.source.runId}:\n${listed.out}`);
  const shown = must(run("show", state.source.runId), "assay show");
  check(shown.out.includes(state.source.runId), "show does not name the run");
  const json = JSON.parse(
    must(run("show", state.source.runId, "--json"), "assay show --json").out,
  ) as unknown;
  check(typeof json === "object" && json !== null, "show --json did not print one JSON document");
  check(existsSync(SCRATCH_STORE), "the scratch store was not created");
  check(walkFiles(XDG_DATA).length === 0, "something was written to the default data directory");
  const first = counts(imported);
  return `imported ${first.stored} records, a repeat stored 0 and left ${counts(again).unchanged} unchanged; list and show (text and --json) name ${state.source.runId}; default store untouched`;
});

step("the CLI loads the configured adapter from a different working directory", () => {
  const config = join(CONSUMER, "assay.config.json");
  const source = state.source;
  check(source !== undefined, "no source was made");
  const cli = join(CONSUMER, "vendor/assay/apps/cli/src/bin.ts");
  const viaFlag = must(
    sh([BUN, cli, "list", "--config", config, "--store", SCRATCH_STORE], OUTSIDE),
    "list --config from elsewhere",
  );
  check(viaFlag.out.includes(source?.runId ?? "?"), "list via --config does not show the run");
  const viaEnv = must(
    sh([BUN, cli, "show", source?.runId ?? "", "--store", SCRATCH_STORE], OUTSIDE, { ASSAY_CONFIG: config }),
    "show via ASSAY_CONFIG from elsewhere",
  );
  check(viaEnv.out.includes(source?.runId ?? "?"), "show via ASSAY_CONFIG does not name the run");
  const nested = must(
    sh([BUN, cli, "list", "--store", SCRATCH_STORE], join(CONSUMER, "libs/assay-adapter/test")),
    "list from a subdirectory",
  );
  check(
    nested.out.includes(source?.runId ?? "?"),
    "list from a subdirectory does not find the configuration",
  );
  const imported = must(
    sh(
      [
        BUN,
        cli,
        "import",
        join(source?.location ?? ""),
        "--config",
        config,
        "--store",
        join(WORK, "store", "other.sqlite"),
      ],
      OUTSIDE,
    ),
    "import from elsewhere",
  );
  check(walkFiles(XDG_DATA).length === 0, "something was written to the default data directory");
  return `cwd ${relative(WORK, OUTSIDE)}: --config, ASSAY_CONFIG and a subdirectory all load the consumer's adapter; ${tail(imported.out, 1).trim()}`;
});

/** `bun run validate` with both streams in one, in order, so the chain's order and the type check's silence can be read. */
function runValidate(cwd: string): Ran {
  const ran = must(sh(["/bin/sh", "-c", '"$0" run validate 2>&1', BUN], cwd), "bun run validate");
  const problems = validateProblems(ran.out);
  check(problems.length === 0, `${problems.join("\n")}\n${tail(ran.out)}`);
  return ran;
}

step("the validation entry point runs verify, type check, and tests together", () => {
  runValidate(CONSUMER);
  return "bun run validate ran vendor:verify (verified), a silent typecheck, and test (all pass), in order";
});

step("commit the consumer and clone it fresh", () => {
  must(git(CONSUMER, "add", "-A"), "git add");
  const staged = trackedNodeModules(must(git(CONSUMER, "ls-files"), "git ls-files").out);
  check(staged.length === 0, `node_modules is tracked: ${staged.slice(0, 5).join(", ")}`);
  must(git(CONSUMER, "commit", "-q", "-m", "synthetic consumer with vendored Assay"), "git commit");
  const tracked = must(git(CONSUMER, "ls-files", "vendor/assay"), "git ls-files")
    .out.trim()
    .split("\n").length;
  check(
    !must(git(CONSUMER, "status", "--porcelain"), "git status").out.trim(),
    "the tree is dirty after the commit",
  );
  state.commit = must(git(CONSUMER, "rev-parse", "HEAD"), "git rev-parse").out.trim();
  must(sh(["git", "clone", "-q", `file://${CONSUMER}`, FRESH], WORK), "git clone");
  return `${tracked} vendor/assay files tracked; cloned to a fresh checkout`;
});

step("fresh clone: frozen install with a second empty cache, no lockfile change", () => {
  cacheInUse = CACHE_TWO;
  check(readdirSync(CACHE_TWO).length === 0, "the second cache is not empty");
  const committed = readFileSync(join(FRESH, "bun.lock"));
  const emptyBefore = readdirSync(CACHE_TWO).length === 0;
  const started = performance.now();
  must(sh([BUN, "install", "--frozen-lockfile"], FRESH), "bun install --frozen-lockfile in the clone");
  const seconds = (performance.now() - started) / 1000;
  check(emptyBefore && readdirSync(CACHE_TWO).length > 0, "the second cache was not filled by the install");
  check(
    Buffer.compare(committed, readFileSync(join(FRESH, "bun.lock"))) === 0,
    "bun.lock changed in the fresh clone",
  );
  check(
    !must(git(FRESH, "status", "--porcelain"), "git status").out.trim(),
    "the fresh clone is dirty after install",
  );
  measurements.push(`fresh clone, bun install --frozen-lockfile (empty cache): ${seconds.toFixed(1)}s`);
  const detail = resolutionStep(FRESH, CACHE_TWO);
  return `${seconds.toFixed(1)}s; ${detail}`;
});

step("fresh clone: verify, conformance, type check, and CLI", () => {
  cacheInUse = CACHE_TWO;
  const verified = must(sh([BUN, "run", "vendor:verify"], FRESH), "verify in the clone");
  runValidate(FRESH);
  const made = must(
    sh([BUN, "libs/assay-adapter/scripts/make-source.ts", join(WORK, "source-two")], FRESH),
    "make-source",
  );
  const source = JSON.parse(made.out.trim().split("\n").pop() ?? "{}") as { location: string; runId: string };
  const store = join(WORK, "store", "fresh.sqlite");
  must(sh([BUN, "run", "assay", "import", source.location, "--store", store], FRESH), "import in the clone");
  const listed = must(sh([BUN, "run", "assay", "list", "--store", store], FRESH), "list in the clone");
  check(listed.out.includes(source.runId), "list in the clone does not show the run");
  return `${tail(verified.out, 1)}; validate passed (verify, silent type check, tests); import and list work`;
});

step("a local edit is caught by the verifier and by a repeat snapshot, which writes nothing", () => {
  cacheInUse = CACHE_ONE;
  const target = join(CONSUMER, "vendor/assay/libs/records/src/index.ts");
  const original = readFileSync(target);
  try {
    writeFileSync(target, `${original.toString()}// local edit\n`);
    const verify = sh([BUN, "vendor/assay/tools/vendor/verify.ts"], CONSUMER);
    check(
      verify.code === 1 && /changed|differ|digest/i.test(verify.out + verify.err),
      `the verifier did not fail on an edited file (exit ${verify.code})`,
    );
    const before = must(git(CONSUMER, "status", "--porcelain"), "git status").out;
    const update = sh(
      [BUN, join(args.source, "tools/vendor/main.ts"), "--source", args.source, "--target", CONSUMER],
      WORK,
    );
    check(
      update.code === 1 && /edited locally/.test(update.err + update.out),
      `the update did not abort on a local edit (exit ${update.code}):\n${update.out}${update.err}`,
    );
    check(
      must(git(CONSUMER, "status", "--porcelain"), "git status").out === before,
      "the aborted update changed the tree",
    );
    check(
      !existsSync(join(CONSUMER, "vendor/.assay-staging")),
      "the aborted update left a staging directory",
    );
  } finally {
    writeFileSync(target, original);
  }
  must(sh([BUN, "vendor/assay/tools/vendor/verify.ts"], CONSUMER), "verify after restoring");
  check(
    !must(git(CONSUMER, "status", "--porcelain"), "git status").out.trim(),
    "the tree is not clean after restoring",
  );
  return "verify exits 1 on an edited vendored file; the snapshot command aborts, naming it, and changes nothing; restored, both pass";
});

step("a repeat snapshot from the same source changes nothing in the committed tree", () => {
  const repeat = must(
    sh([BUN, join(args.source, "tools/vendor/main.ts"), "--source", args.source, "--target", CONSUMER], WORK),
    "repeat snapshot",
  );
  check(repeat.out.includes("unchanged"), `not a no-op:\n${repeat.out}`);
  check(
    !must(git(CONSUMER, "status", "--porcelain"), "git status").out.trim(),
    "git status is not clean after a repeat snapshot",
  );
  return tail(repeat.out, 2).replaceAll("\n", " | ");
});

const failed = outcomes.filter((o) => !o.ok);
console.log("");
console.log("prove-install summary");
for (const o of outcomes) console.log(`  ${o.ok ? "PASS" : "FAIL"}  ${o.name}`);
for (const line of measurements) console.log(`  measured: ${line}`);
console.log(`  ${outcomes.length - failed.length}/${outcomes.length} steps passed; Bun ${BUN_VERSION}`);

if (failed.length === 0 && !args.keep) {
  rmSync(WORK, { recursive: true, force: true });
  console.log(`  removed ${WORK}`);
} else {
  console.log(`  kept ${WORK}`);
}
process.exit(failed.length === 0 ? 0 : 1);
