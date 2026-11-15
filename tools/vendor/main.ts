import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { ALLOWLIST } from "./allowlist";
import { SnapshotError, deriveFileSet } from "./closure";
import { recover, snapshot } from "./snapshot";

// Usage: bun tools/vendor/main.ts --target <consumer repo root> [--bun-version <x.y.z>] [--dry-run]
//                                 [--discard-local-edits] [--recover] [--source <assay root>] [--list]

const USAGE = `usage: bun tools/vendor/main.ts --target <consumer repository root> [options]

  --bun-version <x.y.z>    Bun version verified in the consumer (stated in the generated README);
                           required the first time, reused afterwards
  --dry-run                report what would change; write nothing
  --discard-local-edits    replace or restore owned files that were edited locally (never the default)
  --recover                restore the previous snapshot after an interrupted update
  --source <dir>           the Assay checkout (default: this one)
  --list                   print the files the snapshot would contain, then stop (no --target needed)`;

export interface MainDeps {
  readonly snapshot: typeof snapshot;
  readonly recover: typeof recover;
}

export function main(argv: readonly string[], deps: MainDeps = { snapshot, recover }): number {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (["--target", "--source", "--bun-version"].includes(arg)) {
      const value = argv[++i];
      if (value === undefined) return fail(`${arg} needs a value`);
      values.set(arg, value);
    } else if (["--dry-run", "--discard-local-edits", "--recover", "--list", "--help"].includes(arg)) {
      flags.add(arg);
    } else {
      return fail(`unknown argument ${arg}`);
    }
  }
  if (flags.has("--help")) {
    console.log(USAGE);
    return 0;
  }
  const source = resolve(values.get("--source") ?? `${import.meta.dir}/../..`);

  try {
    if (flags.has("--list")) {
      const derived = deriveFileSet(source, ALLOWLIST);
      for (const file of derived.files) console.log(file);
      console.log(`${derived.files.length} files in ${derived.packages.length} packages`);
      return 0;
    }
    const target = values.get("--target");
    if (target === undefined) return fail("--target is required");

    if (flags.has("--recover")) {
      const recovered = deps.recover(target);
      console.log(`recover: ${recovered.action}`);
      for (const problem of recovered.problems) console.error(`  ${problem}`);
      return recovered.problems.length === 0 ? 0 : 1;
    }

    const result = deps.snapshot({
      source,
      target,
      ...(values.has("--bun-version") ? { bunVersion: values.get("--bun-version") as string } : {}),
      discardLocalEdits: flags.has("--discard-local-edits"),
      dryRun: flags.has("--dry-run"),
    });
    const verb =
      result.status === "updated"
        ? "updated"
        : result.status === "would-update"
          ? "would update"
          : "unchanged";
    console.log(`vendor/assay ${verb} at ${result.commit.slice(0, 12)}`);
    console.log(
      `  added ${result.added.length}, changed ${result.changed.length}, removed ${result.removed.length}, unchanged ${result.unchanged.length}` +
        (result.provenanceChanged ? ", UPSTREAM.json changed" : ""),
    );
    for (const [label, paths] of [
      ["added", result.added],
      ["changed", result.changed],
      ["removed", result.removed],
      ["discarded local edit", result.discarded],
    ] as const) {
      for (const path of paths) console.log(`  ${label}: ${path}`);
    }
    for (const warning of result.warnings) console.log(`  warning: ${warning}`);
    return 0;
  } catch (error) {
    if (error instanceof SnapshotError) {
      console.error(
        `vendor snapshot failed:\n${error.problems.map((p) => (p.startsWith(" ") ? p : `  ${p}`)).join("\n")}`,
      );
      return 1;
    }
    console.error(unexpectedFailure(error, values.get("--target")));
    return 1;
  }
}

/** A short message for an error that is not a SnapshotError, with the way out when an update was left half done. */
export function unexpectedFailure(error: unknown, target: string | undefined): string {
  const first = (error instanceof Error ? error.message : String(error)).split("\n")[0];
  const lines = [`vendor snapshot failed unexpectedly: ${first}`];
  if (target !== undefined && existsSync(join(resolve(target), "vendor", ".assay-staging"))) {
    lines.push(
      "  vendor/.assay-staging exists, so the installed tree may be half updated. Run again with --recover to restore the previous snapshot, then retry",
    );
  }
  return lines.join("\n");
}

function fail(message: string): number {
  console.error(`error: ${message}\n${USAGE}`);
  return 2;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
