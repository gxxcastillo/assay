import { isRunMode } from "@assay/adapter-contract";
import { validateRecord } from "@assay/records";
import type { Json, SourceRecord } from "@assay/records";
import type { DelegatedRunRequest } from "./types";

const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isJson = (value: unknown): value is Json => {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  return isObject(value) && Object.values(value).every(isJson);
};

/** The request's own form, judged before anything is read or run. Every problem is reported. */
export function requestProblems(request: DelegatedRunRequest): string[] {
  const problems: string[] = [];
  if (!isObject(request)) return ["the request must be an object"];
  if (!nonBlank(request.suite)) problems.push("suite must be non-blank");
  const mode: unknown = request.mode;
  if (!isRunMode(mode)) {
    problems.push(
      `mode must be one of mock, replay, live; ${typeof mode === "string" ? JSON.stringify(mode) : String(mode)} is not a mode`,
    );
  }
  if (request.runId !== undefined && !nonBlank(request.runId))
    problems.push("runId must be non-blank when given");
  if (request.output !== undefined && !nonBlank(request.output)) {
    problems.push("output must be a non-blank location when given");
  }
  const replayFrom: unknown = request.replayFrom;
  if (replayFrom !== undefined) {
    if (!Array.isArray(replayFrom) || !replayFrom.every(nonBlank)) {
      problems.push("replayFrom must be a list of non-blank locations");
    } else if (new Set(replayFrom).size !== replayFrom.length) {
      problems.push("replayFrom names a location twice");
    }
  }
  if (mode === "replay") {
    if (!Array.isArray(replayFrom) || replayFrom.length === 0) {
      problems.push("a replay needs at least one earlier run to replay from (replayFrom)");
    }
  } else if (Array.isArray(replayFrom) && replayFrom.length > 0) {
    problems.push("replayFrom applies to a replay only");
  }
  if (request.options !== undefined && !isJson(request.options))
    problems.push("options must be plain JSON data");
  const cap = request.spend?.capUsd;
  if (cap !== undefined && !(typeof cap === "number" && Number.isFinite(cap) && cap > 0)) {
    problems.push("spend.capUsd must be a finite amount above zero");
  }
  if (request.spend !== undefined && typeof request.spend.authorized !== "boolean") {
    problems.push("spend.authorized must be true or false");
  }
  // The time is the import's: judge it as the record that carries it will.
  const draft: SourceRecord = {
    kind: "source",
    schemaVersion: 1,
    project: "draft",
    system: "draft",
    sourceId: "draft",
    contentDigest: `sha256:${"0".repeat(64)}`,
    locator: "draft",
    attempt: { importedAt: request.ranAt, adapter: { name: "draft", version: "0" } },
  };
  const result = validateRecord(draft);
  if (!result.ok) problems.push(...result.issues.map((i) => `ranAt ${i.message}`));
  return problems;
}
