// How an addition to a recorded execution is named: a later delivery, such as another scoring, that
// has its own source and its own files under the run it adds to. The research-results mapping writes
// these names and a reader of stored records recognizes them. Both namespaces are reserved: no other
// kind of source may use a source id or an artifact name that starts with one of these prefixes.
//
// Each name holds a pair as a JSON array, so no id, name or path can be read as part of the other,
// whatever separators it contains.

/** Disjoint from `research-results:`, which starts the source id of an execution's own results. */
const SOURCE_PREFIX = "research-results-addition:";

/**
 * The leading `//` keeps it disjoint from every file path a source can list, which is relative and
 * has no empty segment.
 */
const ARTIFACT_PREFIX = "//research-results-addition:";

/** The source id of the addition `addition` to the execution `executionId`. */
export function additionSourceId(executionId: string, addition: string): string {
  return `${SOURCE_PREFIX}${JSON.stringify([executionId, addition])}`;
}

/** The artifact name of the file at `path` that is the addition's own. Its scope is the execution id. */
export function additionArtifactName(addition: string, path: string): string {
  return `${ARTIFACT_PREFIX}${JSON.stringify([addition, path])}`;
}

/**
 * The name of the addition a source id stands for, when it is an addition to `executionId`. Undefined
 * for any other source id: the execution's own results, an addition to another execution, or another
 * kind of source.
 */
export function additionOfSource(sourceId: string, executionId: string): string | undefined {
  if (!sourceId.startsWith(SOURCE_PREFIX)) return undefined;
  let pair: unknown;
  try {
    pair = JSON.parse(sourceId.slice(SOURCE_PREFIX.length));
  } catch {
    return undefined;
  }
  const addition: unknown = Array.isArray(pair) ? pair[1] : undefined;
  // Only the exact spelling `additionSourceId` writes: identity compares source ids as text.
  return typeof addition === "string" && additionSourceId(executionId, addition) === sourceId
    ? addition
    : undefined;
}
