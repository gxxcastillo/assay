import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { UnsupportedSourceVersionError } from "@assay/adapter-contract";
import { ArtifactLocatorError, readArtifact, referenceFile } from "@assay/artifacts";
import type { ArtifactRecord, Digest } from "@assay/records";
import { isObject } from "./check";
import { resultsMetrics } from "./declaration";
import type { ResultsDeclaration, ResultsProtocol } from "./declaration";
import { ResultsFormatError } from "./errors";
import type { ResultsIssue, ResultsIssueCode } from "./errors";
import { RESULTS_FILE, RESULTS_FORMAT_VERSION, caseSchema, manifestSchema } from "./format";
import type { ResultsAssessment, ResultsCase, ResultsManifest } from "./format";

// The strict reader. It refuses in steps, each reporting every problem it finds, and a later step
// runs only when the earlier ones passed: the version; the manifest's shape; the project's protocol
// and whether cases are allowed; what the manifest's parts say about each other; the files it names;
// and the per-case lines. Nothing it names is opened before the project's rules have allowed it.

/** Warning codes the mapping states itself, which a producer may not state. */
export const RESERVED_WARNINGS = [
  "assembled_after_execution",
  "per_case_data_unavailable",
  "no_calls_recorded",
] as const;

/** A file of the source, as verified when it was read. */
export interface ResultsFile {
  /** Relative to the manifest's directory. */
  readonly path: string;
  readonly digest: Digest;
  readonly size: number;
}

/** What was read: the manifest and per-case lines as they passed every check. */
export interface ResearchResults {
  /** The manifest's directory, which every listed path is relative to. */
  readonly directory: string;
  /** The manifest file itself. */
  readonly manifestFile: ResultsFile;
  readonly manifest: ResultsManifest;
  /** The project's rules for the protocol the manifest names. */
  readonly protocol: ResultsProtocol;
  /** The per-case lines; undefined for aggregate-only results. */
  readonly cases: readonly ResultsCase[] | undefined;
}

export interface FindOptions {
  /**
   * File names the adapter recognizes as some other kind of source. A directory that holds the
   * manifest and one of these is ambiguous and refused.
   */
  readonly otherSources?: readonly string[];
}

const refuse = (location: string, path: string, code: ResultsIssueCode): ResultsFormatError =>
  new ResultsFormatError(location, [{ path, code }]);

/**
 * The directory of the research results at `location`: the location itself when it holds
 * `research-results.json`, or its parent when it is that file. Undefined when it is neither, so an
 * adapter can go on to its other sources. Nothing is read.
 */
export function findResults(location: string, options: FindOptions = {}): string | undefined {
  const target = resolve(location);
  if (basename(target) === RESULTS_FILE && existsSync(target) && !statSync(target).isDirectory()) {
    return dirname(target);
  }
  if (!existsSync(join(target, RESULTS_FILE))) return undefined;
  if (options.otherSources?.some((other) => existsSync(join(target, other))) === true) {
    throw refuse(target, "", "ambiguous_source");
  }
  return target;
}

function readManifestBytes(directory: string): Buffer {
  const path = join(directory, RESULTS_FILE);
  let bytes: Buffer;
  try {
    // A link here would let the files it lists be resolved somewhere other than where it lives.
    if (!lstatSync(path).isFile()) throw refuse(directory, "", "unsafe_path");
    bytes = readFileSync(path);
  } catch (error) {
    throw error instanceof ResultsFormatError ? error : refuse(directory, "", "unreadable_file");
  }
  return bytes;
}

/** Parses strict UTF-8 JSON. The parser's own message is dropped: it can quote the source. */
function parseJson(bytes: Uint8Array): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
  } catch {
    return undefined;
  }
}

/**
 * A path that names a file below the manifest's directory by its text alone; links are judged on read.
 * Refusing empty segments also keeps every listed path out of the names an addition gives its files.
 */
const isPlainPath = (path: string): boolean =>
  !path.includes("\\") &&
  !path.includes("\0") &&
  path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");

class Problems {
  readonly found: ResultsIssue[] = [];

  add(path: string, code: ResultsIssueCode): void {
    this.found.push({ path, code });
  }

  throwIfAny(location: string): void {
    if (this.found.length > 0) throw new ResultsFormatError(location, this.found);
  }

  /** Reports a repeat of a key already seen. */
  once(seen: Set<string>, key: string, path: string): void {
    if (seen.has(key)) this.add(path, "duplicate");
    seen.add(key);
  }
}

function checkMetrics(
  entry: ResultsAssessment,
  at: string,
  protocol: ResultsProtocol,
  problems: Problems,
): void {
  const names = new Set<string>();
  const denominators = new Map<string, number>();
  entry.metrics.forEach((metric, index) => {
    const path = `${at}.metrics[${index}]`;
    problems.once(names, metric.name, `${path}.name`);
    const declared = protocol.metrics.find((m) => m.name === metric.name);
    if (declared === undefined) {
      problems.add(`${path}.name`, "unknown_metric");
      return;
    }
    const { denominator } = metric;
    if (declared.denominator === undefined) {
      if (denominator !== undefined) problems.add(`${path}.denominator`, "unknown_field");
    } else if (denominator === undefined) {
      problems.add(`${path}.denominator`, "missing_field");
    } else {
      const earlier = denominators.get(declared.denominator);
      if (earlier !== undefined && earlier !== denominator) {
        problems.add(`${path}.denominator`, "inconsistent_denominator");
      }
      denominators.set(declared.denominator, denominator);
    }
    if (metric.value.state !== "computed") return;
    const { value } = metric.value;
    // Nothing can be computed over an empty population: that is uncomputable, not zero.
    if (denominator === 0) problems.add(`${path}.denominator`, "inconsistent_denominator");
    if (declared.aggregation === "count") {
      if (!Number.isInteger(value) || value < 0) problems.add(`${path}.value.value`, "invalid_value");
      else if (denominator !== undefined && value > denominator) {
        problems.add(`${path}.denominator`, "inconsistent_denominator");
      }
    } else if (declared.aggregation === "rate" && (value < 0 || value > 1)) {
      problems.add(`${path}.value.value`, "invalid_value");
    }
  });
}

/** What the manifest's parts say about each other and about the project's declaration. No file is read. */
function checkManifest(manifest: ResultsManifest, protocol: ResultsProtocol, problems: Problems): void {
  const arms = new Set<string>();
  manifest.arms.forEach((arm, index) => {
    problems.once(arms, arm.armId, `arms[${index}].armId`);
  });

  const assessed = new Set<string>();
  const expected = new Map<string, number>();
  const scoringOfEvaluator = new Map<string, string>();
  manifest.assessments.forEach((entry, index) => {
    const at = `assessments[${index}]`;
    if (!arms.has(entry.armId)) problems.add(`${at}.armId`, "unknown_arm");
    problems.once(assessed, JSON.stringify([entry.armId, entry.scoring]), `${at}.scoring`);

    // Two scoring rules under one evaluator would compare as scored by the same rules.
    const evaluator = JSON.stringify([entry.evaluator.id, entry.evaluator.revision]);
    const scoring = scoringOfEvaluator.get(evaluator);
    if (scoring === undefined) scoringOfEvaluator.set(evaluator, entry.scoring);
    else if (scoring !== entry.scoring) problems.add(`${at}.evaluator`, "shared_evaluator");
    if (entry.evaluator.kind === "ai") {
      if (entry.evaluator.model === undefined) problems.add(`${at}.evaluator.model`, "missing_field");
      if (entry.evaluator.prompt === undefined) problems.add(`${at}.evaluator.prompt`, "missing_field");
    }

    const stated = entry.settings.protocol;
    if (stated !== undefined && !["permitted", "refused"].includes(stated.generic_rescore as string)) {
      problems.add(
        `${at}.settings.protocol.generic_rescore`,
        Object.hasOwn(stated, "generic_rescore") ? "invalid_value" : "missing_field",
      );
    }

    if (manifest.cases === undefined) {
      if (entry.expectedCases !== undefined) problems.add(`${at}.expectedCases`, "unknown_field");
    } else if (entry.expectedCases === undefined) {
      problems.add(`${at}.expectedCases`, "missing_field");
    } else {
      // The scoring rules of one arm judge the same observations.
      const other = expected.get(entry.armId);
      if (other !== undefined && other !== entry.expectedCases) {
        problems.add(`${at}.expectedCases`, "inconsistent_denominator");
      }
      expected.set(entry.armId, entry.expectedCases);
    }
    checkMetrics(entry, at, protocol, problems);
  });

  const paths = new Set<string>([RESULTS_FILE]);
  const listed = [
    ...manifest.artifacts.map((file, index) => ({ file, at: `artifacts[${index}]` })),
    ...(manifest.cases === undefined ? [] : [{ file: manifest.cases, at: "cases" }]),
  ];
  for (const { file, at } of listed) {
    if (!isPlainPath(file.path)) problems.add(`${at}.path`, "unsafe_path");
    else problems.once(paths, file.path, `${at}.path`);
  }

  const codes = new Set<string>();
  manifest.warnings?.forEach((warning, index) => {
    const path = `warnings[${index}].code`;
    if ((RESERVED_WARNINGS as readonly string[]).includes(warning.code)) problems.add(path, "reserved_code");
    problems.once(codes, warning.code, path);
  });
}

const asArtifact = (file: ResultsFile): ArtifactRecord => ({
  kind: "artifact",
  schemaVersion: 1,
  project: "unused",
  scope: "unused",
  name: file.path,
  contentDigest: file.digest,
  size: file.size,
  custody: "referenced",
  locator: file.path,
});

/** Checks that the bytes at a listed path are inside the directory and are the ones the manifest lists. */
async function verifyFile(
  directory: string,
  file: ResultsFile,
  at: string,
  problems: Problems,
): Promise<void> {
  let found: ArtifactRecord;
  try {
    found = await referenceFile({
      project: "unused",
      scope: "unused",
      name: file.path,
      root: directory,
      locator: file.path,
    });
  } catch (error) {
    // The error itself names the path, so only its kind is kept.
    problems.add(`${at}.path`, error instanceof ArtifactLocatorError ? "unsafe_path" : "unreadable_file");
    return;
  }
  if (found.size !== file.size) problems.add(`${at}.size`, "size_mismatch");
  else if (found.contentDigest !== file.digest) problems.add(`${at}.digest`, "digest_mismatch");
}

async function readCases(directory: string, file: ResultsFile): Promise<readonly ResultsCase[]> {
  let bytes: Uint8Array;
  try {
    // Returns only bytes that match the listed digest, so what is parsed is what was verified.
    bytes = await readArtifact(asArtifact(file), { root: directory });
  } catch {
    throw refuse(directory, "cases.digest", "digest_mismatch");
  }
  const problems = new Problems();
  const rows: ResultsCase[] = [];
  let start = 0;
  for (let line = 1; start < bytes.length; line++) {
    const newline = bytes.indexOf(10, start);
    const end = newline < 0 ? bytes.length : newline;
    const content = bytes.subarray(start, end);
    start = end + 1;
    if (content.length === 0) continue;
    const parsed = parseJson(content);
    if (parsed === undefined) problems.add(`cases.line[${line}]`, "invalid_json");
    else {
      const before = problems.found.length;
      caseSchema.check(parsed.value, `cases.line[${line}]`, problems.found);
      // The line number travels with the row for the checks that follow.
      if (problems.found.length === before) rows[line] = parsed.value as ResultsCase;
    }
  }
  problems.throwIfAny(directory);
  return rows;
}

/** `rows` is indexed by line number; `forEach` skips the lines that hold no row. */
function checkCases(
  manifest: ResultsManifest,
  protocol: ResultsProtocol,
  rows: readonly ResultsCase[],
  problems: Problems,
): void {
  const arms = new Set(manifest.arms.map((arm) => arm.armId));
  const evidence = new Set(manifest.artifacts.map((file) => file.path));
  const seen = new Set<string>();
  const rowsOfArm = new Map<string, number>();
  rows.forEach((row, line) => {
    const at = `cases.line[${line}]`;
    if (!arms.has(row.armId)) problems.add(`${at}.armId`, "unknown_arm");
    problems.once(seen, JSON.stringify([row.armId, row.caseId]), `${at}.caseId`);
    rowsOfArm.set(row.armId, (rowsOfArm.get(row.armId) ?? 0) + 1);
    if (row.outcome === "failed" && row.errorCode === undefined) {
      problems.add(`${at}.errorCode`, "missing_field");
    }
    if (row.outcome === "completed" && row.errorCode !== undefined) {
      problems.add(`${at}.errorCode`, "unknown_field");
    }
    const listed = new Set<string>();
    row.evidence?.forEach((path, index) => {
      if (!evidence.has(path)) problems.add(`${at}.evidence[${index}]`, "unknown_evidence");
      problems.once(listed, path, `${at}.evidence[${index}]`);
    });
    // Only a completed case has a result to judge.
    if (row.outcome !== "completed" && row.verdicts.length > 0) {
      problems.add(`${at}.verdicts`, "invalid_value");
    }
    const scorings = new Set<string>();
    row.verdicts.forEach((verdict, index) => {
      const path = `${at}.verdicts[${index}]`;
      if (!manifest.assessments.some((a) => a.armId === row.armId && a.scoring === verdict.scoring)) {
        problems.add(`${path}.scoring`, "unknown_scoring");
      }
      problems.once(scorings, verdict.scoring, `${path}.scoring`);
      const criteria = new Set<string>();
      verdict.criteria.forEach((result, position) => {
        const where = `${path}.criteria[${position}].criterion`;
        if (!protocol.criteria.includes(result.criterion)) problems.add(where, "unknown_criterion");
        problems.once(criteria, result.criterion, where);
      });
    });
  });

  manifest.assessments.forEach((entry, index) => {
    const at = `assessments[${index}]`;
    const expected = entry.expectedCases ?? 0;
    const held = rowsOfArm.get(entry.armId) ?? 0;
    if (held === 0) problems.add(`${at}.armId`, "no_cases");
    if (held > expected) problems.add(`${at}.expectedCases`, "inconsistent_denominator");

    const states = rows
      .filter((row) => row.armId === entry.armId)
      .flatMap((row) => row.verdicts.filter((v) => v.scoring === entry.scoring))
      .flatMap((v) => v.criteria);
    entry.metrics.forEach((metric, position) => {
      const declared = protocol.metrics.find((m) => m.name === metric.name);
      if (declared?.criterion === undefined) return;
      const path = `${at}.metrics[${position}]`;
      const own = states.filter((s) => s.criterion === declared.criterion);
      const passed = own.filter((s) => s.state === "passed").length;
      const judged = passed + own.filter((s) => s.state === "failed").length;
      // The denominator holds at least every case with a verdict, and at most every expected case,
      // whether or not a value could be computed over it: it is recorded either way.
      const denominator = metric.denominator ?? 0;
      if (denominator < judged || denominator > expected) {
        problems.add(`${path}.denominator`, "inconsistent_denominator");
        return;
      }
      if (metric.value.state !== "computed") return;
      // With nothing judged there is nothing to count: that is uncomputable, not zero.
      if (judged === 0) {
        problems.add(`${path}.value.state`, "inconsistent_with_cases");
        return;
      }
      const should = declared.aggregation === "count" ? passed : passed / denominator;
      if (Math.abs(metric.value.value - should) > 1e-9) {
        problems.add(`${path}.value.value`, "inconsistent_with_cases");
      }
    });
  });
}

/** The manifest at `location`, found, read and parsed. Nothing in it is interpreted yet. */
function openManifest(location: string): {
  readonly directory: string;
  readonly bytes: Buffer;
  readonly value: unknown;
} {
  const directory = findResults(location);
  if (directory === undefined) throw refuse(resolve(location), "", "unreadable_file");
  const bytes = readManifestBytes(directory);
  const parsed = parseJson(bytes);
  if (parsed === undefined) throw refuse(directory, "", "invalid_json");
  return { directory, bytes, value: parsed.value };
}

/** The version a parsed manifest states, if it is an object that states one. */
const statedVersion = (value: unknown): unknown => (isObject(value) ? value.formatVersion : undefined);

function checkSchema(directory: string, value: unknown): ResultsManifest {
  const problems = new Problems();
  manifestSchema.check(value, "", problems.found);
  problems.throwIfAny(directory);
  return value as ResultsManifest;
}

/**
 * Checks the format version and schema of the manifest at `location` (the directory, or the manifest
 * in it), and nothing else: no declaration is needed and no file it names is opened. Passing does not
 * mean an import will accept the results.
 *
 * Throws `ResultsFormatError` for every refusal, an unsupported or missing version included.
 */
export function checkResultsManifest(location: string): void {
  const { directory, value } = openManifest(location);
  if (statedVersion(value) !== RESULTS_FORMAT_VERSION) {
    throw refuse(directory, "formatVersion", "unsupported_version");
  }
  checkSchema(directory, value);
}

/**
 * Reads and checks the research results at `location` (the directory, or the manifest in it) against
 * the project's declaration, verifying every file the manifest names. It only reads.
 *
 * Throws `UnsupportedSourceVersionError` for any other format version, before anything else is
 * interpreted, and `ResultsFormatError` (a `SourceFormatError`) otherwise.
 */
export async function readResults(
  location: string,
  declaration: ResultsDeclaration,
): Promise<ResearchResults> {
  const { directory, bytes, value } = openManifest(location);
  const version = statedVersion(value);
  if (version !== RESULTS_FORMAT_VERSION) {
    // The version found is source text, so it is not repeated.
    throw new UnsupportedSourceVersionError(
      declaration.adapter.name,
      version === undefined ? undefined : "(not shown)",
      [RESULTS_FORMAT_VERSION],
    );
  }
  // A declaration that contradicts itself is the project's error, whatever the source holds.
  resultsMetrics(declaration);

  const manifest = checkSchema(directory, value);
  const problems = new Problems();

  const named = manifest.protocol.name;
  const protocol = Object.hasOwn(declaration.protocols, named) ? declaration.protocols[named] : undefined;
  if (protocol === undefined) throw refuse(directory, "protocol.name", "unknown_protocol");
  if (!protocol.revisions.includes(manifest.protocol.revision)) {
    throw refuse(directory, "protocol.revision", "unknown_revision");
  }
  if (manifest.cases !== undefined && protocol.cases !== "allowed") {
    throw refuse(directory, "cases", "cases_not_allowed");
  }

  checkManifest(manifest, protocol, problems);
  problems.throwIfAny(directory);

  for (const [index, file] of manifest.artifacts.entries()) {
    await verifyFile(directory, file, `artifacts[${index}]`, problems);
  }
  if (manifest.cases !== undefined) await verifyFile(directory, manifest.cases, "cases", problems);
  problems.throwIfAny(directory);

  let cases: readonly ResultsCase[] | undefined;
  if (manifest.cases !== undefined) {
    const rows = await readCases(directory, manifest.cases);
    checkCases(manifest, protocol, rows, problems);
    problems.throwIfAny(directory);
    cases = rows.filter(() => true);
  }

  return {
    directory,
    manifestFile: {
      path: RESULTS_FILE,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      size: bytes.length,
    },
    manifest,
    protocol,
    cases,
  };
}
