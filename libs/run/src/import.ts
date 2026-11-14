import type { Adapter, RunMode } from "@assay/adapter-contract";
import { validateRecord } from "@assay/records";
import type { AnyRecord, ObservationRecord, SourceRecord } from "@assay/records";

// Reading one native location through the adapter's own `import` and judging what came back. The main
// import of a run and the earlier runs a replay draws from both go through here, so the same rules
// apply to both: every record valid, exactly one source record, and no operation already stated on it
// (Assay records that itself).

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The origins the calls of an observation may carry for a request of this mode: only a live request may make live calls. */
function originProblems(mode: RunMode, observations: readonly ObservationRecord[]): string[] {
  if (mode === "live") return [];
  const wrong = observations.filter((o) => o.calls.some((c) => c.origin !== mode));
  return wrong.length === 0
    ? []
    : [
        `a ${mode} request produced ${wrong.length} observation(s) with calls of another origin (${[
          ...new Set(wrong.flatMap((o) => o.calls.map((c) => c.origin).filter((origin) => origin !== mode))),
        ].join(", ")}): the runner did not honor the mode`,
      ];
}

export type LocationRead =
  | { readonly ok: true; readonly records: AnyRecord[]; readonly sourceVersion: string }
  | { readonly ok: false; readonly problems: string[]; readonly cause?: unknown };

/**
 * Reads `location` through the adapter and validates the result. `mode` is given for the runner's own
 * output, whose calls must carry the origin the request allowed; an earlier run a replay draws from may
 * be of any origin and gives none. Nothing is written.
 */
export async function readLocation(
  adapter: Adapter,
  input: { readonly project: string; readonly location: string; readonly importedAt: string },
  mode?: RunMode,
): Promise<LocationRead> {
  let imported: Awaited<ReturnType<Adapter["import"]>>;
  try {
    imported = await adapter.import(input);
  } catch (cause) {
    return { ok: false, problems: [`its import failed: ${messageOf(cause)}`], cause };
  }
  const problems: string[] = [];
  const valid: AnyRecord[] = [];
  (Array.isArray(imported?.records) ? imported.records : []).forEach((record: unknown, index: number) => {
    const result = validateRecord(record);
    if (result.ok) valid.push(result.record);
    else {
      const issue = result.issues[0];
      problems.push(`record ${index}: ${issue?.path || "(record)"}: ${issue?.message}`);
    }
  });
  // The source version is the one thing besides the records that the run takes from the import result
  // (it is reported for each replay source), so it must be what the contract says: one of the versions
  // the adapter declares it reads.
  const version: unknown = imported?.sourceVersion;
  if (typeof version !== "string" || version.trim() === "") {
    problems.push(
      `its import reported no source version (${JSON.stringify(version) ?? "undefined"}), not a non-empty text`,
    );
  } else if (!adapter.sourceVersions.includes(version)) {
    problems.push(
      `its import reported source version ${JSON.stringify(version)}, which is not one the adapter reads (${adapter.sourceVersions.join(", ")})`,
    );
  }
  const sources = valid.filter((r): r is SourceRecord => r.kind === "source");
  if (sources.length !== 1)
    problems.push(`its import yielded ${sources.length} source records, not exactly one`);
  for (const source of sources) {
    if (source.attempt.operation !== undefined) {
      problems.push("its import already states an operation on the source record; Assay records that itself");
    }
  }
  if (mode !== undefined) {
    problems.push(
      ...originProblems(
        mode,
        valid.filter((r): r is ObservationRecord => r.kind === "observation"),
      ),
    );
  }
  return problems.length > 0
    ? { ok: false, problems }
    : { ok: true, records: valid, sourceVersion: imported.sourceVersion };
}
