import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Allowlist } from "./allowlist";
import type { SourceState } from "./source";

// Shared fixtures for the vendoring tests: a small synthetic Assay-shaped workspace (never the real
// store, corpus, or any sibling repository), temp-dir helpers, and a git helper for synthetic repos.

export const REAL_VERIFY = join(import.meta.dir, "verify.ts");

export function write(root: string, files: Record<string, string | Uint8Array>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export function manifest(name: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ name, version: "0.1.0", private: true, type: "module", ...extra }, null, 2)}\n`;
}

/** The allowlist for the synthetic workspace. */
export const SYNTHETIC: Allowlist = {
  packages: ["apps/tool", "libs/alpha", "libs/beta"],
  files: ["NOTICE", "tsconfig.json", "tools/vendor/verify.ts"],
};

/** Files of a synthetic upstream: alpha <- beta <- tool, plus things a snapshot must leave out. */
export function syntheticFiles(): Record<string, string | Uint8Array> {
  return {
    NOTICE: "synthetic notice\n",
    "tsconfig.json": '{ "compilerOptions": { "strict": true } }\n',
    "tools/vendor/verify.ts": readFileSync(REAL_VERIFY),
    "libs/alpha/package.json": manifest("@assay/alpha", { exports: { ".": "./src/index.ts" } }),
    "libs/alpha/src/index.ts": 'export { helper } from "./helper";\nexport const alpha = 1;\n',
    "libs/alpha/src/helper.ts": "export const helper = 2;\n",
    "libs/alpha/src/unused.ts": "export const unused = 3;\n",
    "libs/alpha/test/alpha.test.ts": 'import { alpha } from "../src";\nconsole.log(alpha);\n',
    "libs/beta/package.json": manifest("@assay/beta", {
      exports: { ".": "./src/index.ts", "./extra": "./src/extra.ts" },
      dependencies: { "@assay/alpha": "workspace:*" },
    }),
    "libs/beta/src/index.ts": 'import { alpha } from "@assay/alpha";\nexport const beta = alpha + 1;\n',
    "libs/beta/src/extra.ts": "export const extra = true;\n",
    "apps/tool/package.json": manifest("@assay/tool", {
      bin: { tool: "./src/bin.ts" },
      exports: { ".": "./src/main.ts" },
      dependencies: { "@assay/alpha": "workspace:*", "@assay/beta": "workspace:*" },
    }),
    "apps/tool/src/bin.ts":
      '#!/usr/bin/env bun\nimport { main } from "./main";\nprocess.exitCode = main();\n',
    "apps/tool/src/main.ts":
      'import { beta } from "@assay/beta";\nimport { extra } from "@assay/beta/extra";\nexport const main = () => (extra ? 0 : beta);\n',
    "memory/notes.md": "private working memory\n",
    "docs/notes.md": "notes\n",
    "libs/alpha/node_modules/leftover/index.js": "module.exports = 1;\n",
  };
}

export const COMMIT_A = "a".repeat(40);
export const COMMIT_B = "b".repeat(40);

/** A source state with a settable commit and no dirt, for tests that do not need git. */
export function stubState(initial = COMMIT_A): SourceState & { commitId: string; dirtyReasons: string[] } {
  const state = {
    commitId: initial,
    dirtyReasons: [] as string[],
    commit: () => state.commitId,
    dirty: () => state.dirtyReasons,
  };
  return state;
}

export function git(dir: string, ...args: string[]): string {
  const result = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "-C",
      dir,
      ...args,
    ],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  );
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

export function gitInitAndCommit(dir: string): string {
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A", "-f");
  git(dir, "commit", "-q", "-m", "synthetic");
  return git(dir, "rev-parse", "HEAD");
}

export interface TreeEntry {
  readonly bytes: string;
  readonly mtimeMs: number;
}

/** Every file under a directory (not into node_modules) with its bytes and mtime, for before/after comparison. */
export function treeState(dir: string): Record<string, TreeEntry> {
  const out: Record<string, TreeEntry> = {};
  const walk = (current: string, prefix: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else out[rel] = { bytes: readFileSync(full).toString("base64"), mtimeMs: statSync(full).mtimeMs };
    }
  };
  walk(dir, "");
  return out;
}
