// How an addition to a recorded execution is named: a later delivery, such as another scoring, that
// has its own source and its own files under the run it adds to. The research-results mapping writes
// these names and a reader of stored records recognizes them. Both namespaces are reserved: no other
// kind of source may use a source id or an artifact name that starts with one of these prefixes.
//
// Each name holds a pair as a JSON array, so no id, name or path can be read as part of the other,
// whatever separators it contains.

const EXECUTION_PREFIX = "research-results:";

/** Disjoint from `research-results:`, which starts the source id of an execution's own results. */
const SOURCE_PREFIX = "research-results-addition:";

/**
 * The leading `//` keeps it disjoint from every file path a source can list, which is relative and
 * has no empty segment.
 */
const ARTIFACT_PREFIX = "//research-results-addition:";

/** The source id of an execution's own results, which additions add to. */
export function executionSourceId(executionId: string): string {
  return `${EXECUTION_PREFIX}${executionId}`;
}

/** The source id of the addition `addition` to the execution `executionId`. */
export function additionSourceId(executionId: string, addition: string): string {
  return `${SOURCE_PREFIX}${JSON.stringify([executionId, addition])}`;
}

/** The artifact name of the file at `path` that is the addition's own. Its scope is the execution id. */
export function additionArtifactName(addition: string, path: string): string {
  return `${ARTIFACT_PREFIX}${JSON.stringify([addition, path])}`;
}

/** The pair `text` holds after `prefix`, only in the exact spelling the functions above write. */
function pairAfter(prefix: string, text: string): readonly [string, string] | undefined {
  if (!text.startsWith(prefix)) return undefined;
  let pair: unknown;
  try {
    pair = JSON.parse(text.slice(prefix.length));
  } catch {
    return undefined;
  }
  if (!Array.isArray(pair)) return undefined;
  const [first, second] = pair as unknown[];
  if (typeof first !== "string" || typeof second !== "string") return undefined;
  // Identity compares source ids and artifact names as text.
  return `${prefix}${JSON.stringify([first, second])}` === text ? [first, second] : undefined;
}

/** What a source id says it adds to, when it is an addition's. */
export function readAdditionSourceId(
  sourceId: string,
): { readonly executionId: string; readonly addition: string } | undefined {
  const pair = pairAfter(SOURCE_PREFIX, sourceId);
  return pair === undefined ? undefined : { executionId: pair[0], addition: pair[1] };
}

/** The addition and path an artifact name stands for, when it names an addition's own file. */
export function readAdditionArtifactName(
  name: string,
): { readonly addition: string; readonly path: string } | undefined {
  const pair = pairAfter(ARTIFACT_PREFIX, name);
  return pair === undefined ? undefined : { addition: pair[0], path: pair[1] };
}

/**
 * The name of the addition a source id stands for, when it is an addition to `executionId`. Undefined
 * for any other source id: the execution's own results, an addition to another execution, or another
 * kind of source.
 */
export function additionOfSource(sourceId: string, executionId: string): string | undefined {
  const read = readAdditionSourceId(sourceId);
  return read?.executionId === executionId ? read.addition : undefined;
}
