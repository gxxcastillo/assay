import type { ProjectControls } from "@assay/inspect";
import type { CopyDeletion, DeleteCopyOutcome, DestinationOptIn } from "@assay/store";
import { indent, lines, shortId } from "./format";

// The data controls a project has set (access restriction, hosted-destination opt-in, Assay's own
// copies), and what the commands that change them report. Plain text for people; `--json` prints the
// same facts as data.

export interface StoreState {
  readonly path: string;
  readonly exists: boolean;
  /** Set when the store was written by an older Assay and was read without being upgraded: its schema version. */
  readonly olderVersion?: number;
}

const destinationText = (d: DestinationOptIn): string =>
  `${JSON.stringify(d.destination)} since ${d.since}${d.reason === undefined ? "" : ` (${d.reason})`}`;

/** The two facts every report of the project's controls states: whether evidence may be read, and where it may go. */
export function controlsLines(controls: ProjectControls): string[] {
  const r = controls.restriction;
  return [
    r === null
      ? "access: unrestricted"
      : `access: RESTRICTED since ${r.since}: ${r.reason} (list, show, compare, rescore, run, and export of evidence are refused; \`assay unrestrict\` lifts it)`,
    controls.hostedDestinations.length === 0
      ? "hosted destinations: none enabled (off by default: no evidence goes to a hosted destination)"
      : `hosted destinations: ${controls.hostedDestinations.map(destinationText).join("; ")}`,
  ];
}

/** `assay show` with no argument: the project's controls, readable while the project is restricted. */
export function formatControls(
  controls: ProjectControls,
  store: StoreState,
  deleted: readonly CopyDeletion[] | null,
): string {
  const r = controls.restriction;
  return lines(
    `project ${controls.project}   store ${store.path}${store.exists ? "" : " (not created yet: nothing has been imported)"}`,
    store.olderVersion === undefined
      ? undefined
      : `(written by an older Assay, schema version ${store.olderVersion}: read as it is, not upgraded; it predates hosted-destination opt-ins and copy deletions, so none are held)`,
    "",
    "ACCESS",
    indent(
      r === null
        ? "unrestricted: evidence can be listed, shown, compared, assessed, and exported"
        : `RESTRICTED since ${r.since}: ${r.reason}`,
    ),
    r === null
      ? undefined
      : indent(
          "list, show of evidence, compare, rescore, run, and export are refused until `assay unrestrict`",
        ),
    "",
    "HOSTED DESTINATIONS (opt-in, per project, off by default)",
    controls.hostedDestinations.length === 0
      ? indent(
          "none enabled: no adapter that sends evidence to a hosted service is dispatched, and no export names one",
        )
      : [
          ...controls.hostedDestinations.map((d) => indent(`enabled: ${destinationText(d)}`)),
          indent(
            "enabling only permits: Assay has no hosted transport, so `assay export --hosted` still sends nothing",
          ),
        ],
    indent("`assay destination enable <name>` and `assay destination disable <name>` change this"),
    "",
    "COPIES",
    controls.copyArea === null
      ? indent("no store yet, so Assay holds no copy of any artifact")
      : indent(`Assay's own captured copies of artifact bytes are kept in ${controls.copyArea}`),
    deleted === null
      ? indent("deleted copies: not shown while the project is restricted")
      : deleted.length === 0
        ? indent("deleted copies: none")
        : [
            indent(
              `deleted copies (${deleted.length}): the records are unchanged; reports show them as deleted`,
            ),
            ...deleted.map((d) =>
              indent(
                `${shortId(d.artifact)} deleted ${d.deletedAt}${d.reason === undefined ? "" : `: ${d.reason}`}${d.bytesRemoved ? "" : " (no file was found to remove)"}`,
                4,
              ),
            ),
          ],
    indent(
      "`assay delete <artifact-id>` deletes one; a referenced artifact is the project's own file and is never touched",
    ),
    indent("the store itself is deleted by removing the file above and its `.captured` directory"),
  );
}

export function formatDeletion(
  outcome: DeleteCopyOutcome,
  info: { project: string; name: string | null; copyArea: string },
): string {
  const d = outcome.deletion;
  const what = `${shortId(d.artifact)}${info.name === null ? "" : ` (${info.name})`}`;
  if (outcome.result === "already_deleted") {
    return lines(
      `Assay's copy of ${what} was already deleted at ${d.deletedAt}${d.reason === undefined ? "" : `: ${d.reason}`}; nothing changed`,
    );
  }
  return lines(
    `deleted Assay's copy of ${what} in project ${info.project}`,
    indent(
      d.bytesRemoved
        ? `the file was removed from ${info.copyArea}`
        : `no file was found in ${info.copyArea} to remove; the deletion is recorded`,
    ),
    d.reason === undefined ? undefined : indent(`reason: ${d.reason}`),
    indent(
      "no record was rewritten or removed: `assay show` now reports the artifact as deleted, which is not the same as missing",
    ),
  );
}

export function formatDestination(
  action: "enable" | "disable",
  info: { project: string; name: string; changed: boolean; optIn?: DestinationOptIn },
): string {
  if (action === "enable") {
    const since = info.optIn?.since ?? "";
    return lines(
      info.changed
        ? `hosted destination ${JSON.stringify(info.name)} is now enabled for project ${info.project}`
        : `hosted destination ${JSON.stringify(info.name)} was already enabled for project ${info.project} (since ${since})`,
      indent(
        "an adapter that sends evidence to this destination can now be dispatched by `rescore` and `run`, behind the rest of the gate",
      ),
      indent("Assay has no hosted transport of its own: `assay export --hosted` still sends nothing"),
      indent(`\`assay destination disable ${info.name}\` turns it off again`),
    );
  }
  return lines(
    info.changed
      ? `hosted destination ${JSON.stringify(info.name)} is no longer enabled for project ${info.project}`
      : `hosted destination ${JSON.stringify(info.name)} was not enabled for project ${info.project}`,
  );
}
