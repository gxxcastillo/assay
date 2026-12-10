import { resolve } from "node:path";
import {
  RESULTS_FILE,
  RESULTS_FORMAT_VERSION,
  ResultsFormatError,
  checkResultsManifest,
  findResults,
} from "@assay/results";
import { printJson } from "./context";
import { CliError, EXIT } from "./errors";
import type { Io } from "./io";

// `assay check`: a producer's manifest against the research-results format version and schema, before
// any adapter accepts its protocol. It reads that one file: no project, adapter or store is involved.

/** What only an import checks. */
const PENDING = {
  manifest_consistency:
    "agreement between the manifest's parts and with the adapter's declaration, including valid arm references and unique, contained evidence paths; also the format's other rules beyond the schema",
  protocol_acceptance: "whether the adapter accepts the protocol, its revision, and per-case results",
  case_consistency: "the per-case lines, and their agreement with the manifest",
  referenced_file_verification: "each listed file's presence, containment, size and digest",
} as const;

export function checkCommand(io: Io, json: boolean, location: string): number {
  const target = resolve(io.cwd, location);
  try {
    checkResultsManifest(target);
  } catch (error) {
    if (!(error instanceof ResultsFormatError)) throw error;
    // A long list is cut short in the message, which then says how many more; `--json` has them all.
    const cut = !json && /; and \d+ more$/.test(error.message);
    let hint: string | undefined;
    if (findResults(target) === undefined)
      hint = `check needs ${RESULTS_FILE} or the directory holding it, and permission to access it`;
    else if (cut) hint = "run `assay check` with --json for every issue";
    throw new CliError(EXIT.source, error.message, hint, { details: { issues: error.issues } });
  }
  if (json) {
    printJson(io, {
      scope: "manifest_schema",
      formatVersion: RESULTS_FORMAT_VERSION,
      pending: Object.keys(PENDING),
    });
    return 0;
  }
  io.stdout(
    [
      `manifest schema check passed (${RESULTS_FORMAT_VERSION})`,
      "only the manifest's format version and schema were checked; still checked at import:",
      ...Object.entries(PENDING).map(([check, meaning]) => `  ${check}: ${meaning}`),
      "",
    ].join("\n"),
  );
  return 0;
}
