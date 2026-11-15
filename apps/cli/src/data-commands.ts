import { resolve } from "node:path";
import { exportEvidence, requireExportAccess } from "@assay/export";
import type { ExportDestination, ExportSelection } from "@assay/export";
import { emptyControls, projectControls, resolveSubject } from "@assay/inspect";
import type { ProjectControls } from "@assay/inspect";
import type { RecordId } from "@assay/records";
import { StoreNeedsUpgradeError, readOlderStoreControls } from "@assay/store";
import type { Store } from "@assay/store";
import { context, openExisting, openExistingForWrite, openOwn, printJson } from "./context";
import type { Context } from "./context";
import { CliError, EXIT } from "./errors";
import { formatControls, formatDeletion, formatDestination } from "./format-data";
import { formatExport, viewOf } from "./format-export";
import type { Io } from "./io";

// The commands that govern where evidence may go and what copies Assay keeps: export, delete (Assay's
// own captured copy of an artifact), the hosted-destination opt-in, and the project-level `show`.
// The rules are in `@assay/export` and `@assay/store`; this file reads options, resolves names to
// stored things, and prints.

export interface DataOptions {
  readonly config: string | undefined;
  readonly store: string | undefined;
  readonly json: boolean;
  readonly reason: string | undefined;
  readonly runs: readonly string[];
  readonly assessments: readonly string[];
  readonly observations: readonly string[];
  readonly all: boolean;
  readonly to: string | undefined;
  readonly hosted: string | undefined;
  readonly overwrite: boolean;
  readonly allowInsideRepository: boolean;
}

const noStore = (ctx: Context, what: string, hint: string): CliError =>
  new CliError(
    EXIT.notFound,
    `nothing to ${what}: project ${ctx.project.config.project} has no store at ${ctx.storePath}`,
    hint,
  );

/** What a person gave for `--observation`/`delete`: a full record id, or a unique prefix of one (at least four hex digits). */
const prefixOf = (kind: "observation" | "artifact") => new RegExp(`^${kind}:sha256:[0-9a-f]{4,64}$`);
const FULL_ARTIFACT_ID = /^artifact:sha256:[0-9a-f]{64}$/;

/** Every stored version of every artifact the project's observations name, so a prefix can be resolved. */
function storedArtifacts(store: Store): RecordId<"artifact">[] {
  const ids = new Set<RecordId<"artifact">>();
  for (const summary of store.listRuns()) {
    for (const observation of store.listObservations({ run: summary.ref })) {
      for (const version of observation.versions) {
        const record = store.getVersion(version.id)?.record;
        if (record?.kind !== "observation") continue;
        for (const output of record.outputs) ids.add(output.artifact);
      }
    }
  }
  return [...ids].sort();
}

function storedObservations(store: Store): RecordId<"observation">[] {
  const ids: RecordId<"observation">[] = [];
  for (const summary of store.listRuns()) {
    for (const observation of store.listObservations({ run: summary.ref })) {
      for (const version of observation.versions) ids.push(version.id as RecordId<"observation">);
    }
  }
  return ids.sort();
}

/** Resolves a record id or a unique prefix of one among `candidates`; names the problem when it cannot. */
function resolvePrefix<K extends "observation" | "artifact">(
  kind: K,
  text: string,
  candidates: () => readonly RecordId<K>[],
  flag: string,
): RecordId<K> {
  const wanted = text.trim();
  if (!prefixOf(kind).test(wanted)) {
    throw new CliError(
      EXIT.usage,
      `${flag} ${JSON.stringify(text)} is not ${kind === "observation" ? "an observation" : "an artifact"} record id`,
      `give the id as shown in \`assay show --json\` (${kind}:sha256:<digest>), or at least four hex digits of it`,
    );
  }
  const all = candidates();
  const exact = all.find((id) => id === wanted);
  if (exact !== undefined) return exact;
  const found = all.filter((id) => id.startsWith(wanted));
  if (found.length === 1) return found[0] as RecordId<K>;
  if (found.length === 0) {
    throw new CliError(
      EXIT.notFound,
      `${flag} ${JSON.stringify(text)} is not a stored ${kind} of this project`,
    );
  }
  throw new CliError(
    EXIT.notFound,
    `${flag} ${JSON.stringify(text)} matches ${found.length} stored ${kind}s`,
    "give a longer prefix, or the whole id",
  );
}

/** What `--run`, `--assessment`, `--observation`, and `--all` name, as the selection the library takes. */
function selectionOf(store: Store, options: DataOptions): ExportSelection {
  const runs = options.runs.map((text) => {
    const subject = resolveSubject(store, text);
    if (subject.kind !== "run") {
      throw new CliError(
        EXIT.usage,
        `--run ${JSON.stringify(text)} names an assessment, not a run`,
        "name an assessment with --assessment",
      );
    }
    return subject.ref;
  });
  const assessments = options.assessments.map((text) => {
    const subject = resolveSubject(store, text);
    if (subject.kind !== "assessment") {
      throw new CliError(
        EXIT.usage,
        `--assessment ${JSON.stringify(text)} names a run, not an assessment`,
        "name a run with --run",
      );
    }
    return subject.id;
  });
  const observations = options.observations.map((text) =>
    resolvePrefix("observation", text, () => storedObservations(store), "--observation"),
  );
  return {
    ...(options.all ? { all: true } : {}),
    ...(runs.length === 0 ? {} : { runs }),
    ...(assessments.length === 0 ? {} : { assessments }),
    ...(observations.length === 0 ? {} : { observations }),
  };
}

/**
 * Exports evidence as a bundle to a local file, or to a hosted destination (which only the gate
 * exists for: refused unless the project enabled it, and then not implemented, so nothing is sent).
 * The command line is judged first, then the project's access restriction before any name is
 * resolved or any evidence read, then the library's own order (the hosted opt-in, the local path).
 */
export async function exportCommand(io: Io, options: DataOptions): Promise<number> {
  const named = options.runs.length + options.assessments.length + options.observations.length;
  if (!options.all && named === 0) {
    throw new CliError(
      EXIT.usage,
      "export needs something to export: --run <key>, --assessment <id>, --observation <id>, or --all",
      "an export names its contents explicitly; each run or assessment brings everything needed to read it",
    );
  }
  if ((options.to === undefined) === (options.hosted === undefined)) {
    throw new CliError(
      EXIT.usage,
      "export needs exactly one destination: --to <path> (a local file) or --hosted <name>",
      "a hosted destination is refused unless the project enabled it with `assay destination enable`, and no hosted transport exists yet",
    );
  }
  if (options.to !== undefined && options.to.trim() === "") {
    throw new CliError(EXIT.usage, "--to needs a path");
  }
  if (options.hosted !== undefined && options.hosted.trim() === "") {
    throw new CliError(EXIT.usage, "--hosted needs the destination's name");
  }
  if (options.hosted !== undefined && (options.overwrite || options.allowInsideRepository)) {
    throw new CliError(EXIT.usage, "--overwrite and --allow-inside-repository apply only to --to");
  }

  const ctx = context(io, options);
  const store = openExisting(ctx);
  if (store === undefined) {
    throw noStore(ctx, "export", "import a source first with `assay import`");
  }
  try {
    const destination: ExportDestination =
      options.hosted !== undefined
        ? { kind: "hosted", name: options.hosted.trim() }
        : {
            kind: "local",
            path: resolve(io.cwd, options.to as string),
            ...(options.overwrite ? { overwrite: true } : {}),
            ...(options.allowInsideRepository ? { allowInsideRepository: true } : {}),
          };
    // A restricted project is refused before any name is resolved (resolving reads evidence): for a
    // local file with the stored reason, for a hosted destination with every reason the gate has. No
    // selection is built for it.
    if (!store.checkAccess("export").allowed) requireExportAccess(store, destination);
    const selection = selectionOf(store, options);

    const result = await exportEvidence(store, selection, destination);
    const view = viewOf(result, store.path);
    if (options.json) printJson(io, view);
    else io.stdout(formatExport(view));
    return 0;
  } finally {
    store.close();
  }
}

/**
 * Deletes Assay's own copy of one artifact's bytes. Only a captured artifact has one; a referenced
 * artifact is the project's own file and is refused (exit 10) with nothing touched. Repeating it
 * changes nothing. Allowed while the project is restricted, given the artifact's full id (finding an
 * artifact by a prefix reads evidence, which a restriction refuses).
 */
export async function deleteCommand(io: Io, options: DataOptions, artifact: string): Promise<number> {
  const ctx = context(io, options);
  const store = openExistingForWrite(ctx);
  if (store === undefined)
    throw noStore(ctx, "delete", "Assay holds no copy of anything in a project without a store");
  try {
    const wanted = artifact.trim();
    let id: RecordId<"artifact">;
    if (FULL_ARTIFACT_ID.test(wanted)) {
      id = wanted as RecordId<"artifact">;
    } else {
      store.requireAccess("inspect");
      id = resolvePrefix("artifact", wanted, () => storedArtifacts(store), "<artifact>");
    }
    const outcome = store.deleteCopy(id, options.reason === undefined ? {} : { reason: options.reason });
    const known = store.checkAccess("inspect").allowed ? store.getVersion(id)?.record : undefined;
    const name = known?.kind === "artifact" ? known.name : null;
    if (options.json) {
      printJson(io, {
        project: store.project,
        store: store.path,
        copyArea: store.copyArea,
        artifact: id,
        name,
        result: outcome.result,
        deletion: outcome.deletion,
      });
    } else {
      io.stdout(formatDeletion(outcome, { project: store.project, name, copyArea: store.copyArea }));
    }
    return 0;
  } finally {
    store.close();
  }
}

/**
 * `assay destination enable|disable <name>`: the project's opt-in for a hosted destination. Off by
 * default and per project; enabling creates the store when there is none (it is project state, like
 * the restriction), disabling never does. Allowed while restricted: the opt-in is not evidence.
 */
export async function destinationCommand(
  io: Io,
  options: DataOptions,
  action: string,
  name: string,
): Promise<number> {
  if (action !== "enable" && action !== "disable") {
    throw new CliError(
      EXIT.usage,
      `destination takes enable or disable, not ${JSON.stringify(action)}`,
      "usage: assay destination enable <name> [--reason <text>] | assay destination disable <name>",
    );
  }
  const wanted = name.trim();
  if (wanted === "") throw new CliError(EXIT.usage, "name the destination: assay destination enable <name>");
  if (action === "disable" && options.reason !== undefined) {
    throw new CliError(EXIT.usage, "destination disable does not take --reason");
  }

  const ctx = context(io, options);
  const store = action === "enable" ? openOwn(ctx) : openExistingForWrite(ctx);
  try {
    const project = ctx.project.config.project;
    if (action === "enable") {
      const before = (store as Store).destinations().some((d) => d.destination === wanted);
      const optIn = (store as Store).enableDestination(wanted, options.reason);
      if (options.json) {
        printJson(io, { project, destination: wanted, enabled: true, changed: !before, optIn });
      } else {
        io.stdout(formatDestination("enable", { project, name: wanted, changed: !before, optIn }));
      }
      return 0;
    }
    const was = store?.disableDestination(wanted) ?? false;
    if (options.json) printJson(io, { project, destination: wanted, enabled: false, changed: was });
    else io.stdout(formatDestination("disable", { project, name: wanted, changed: was }));
    return 0;
  } finally {
    store?.close();
  }
}

/**
 * `assay show` with no argument: the project's data controls (access restriction, hosted-destination
 * opt-in, where Assay keeps its own copies, and which were deleted). Refused for nothing: the controls
 * are the project's own state, and a restricted project is exactly when they are worth reading. The
 * list of deleted copies is evidence and is withheld while restricted. A store from an older Assay is
 * read as it is, never upgraded.
 */
export async function controlsCommand(io: Io, options: DataOptions): Promise<number> {
  const ctx = context(io, options);
  const project = ctx.project.config.project;
  let store: Store | undefined;
  try {
    store = openExisting(ctx);
  } catch (error) {
    if (!(error instanceof StoreNeedsUpgradeError)) throw error;
    // A store from an older Assay: its controls are read as the file is, without upgrading it. It
    // predates opt-ins and deletions, so there are none to report.
    const older = readOlderStoreControls({ project, path: ctx.storePath });
    const controls: ProjectControls = {
      project,
      restriction: older?.restriction ?? null,
      hostedDestinations: [],
      copyArea: older?.copyArea ?? null,
    };
    const deleted = controls.restriction !== null ? null : [];
    const state = { path: ctx.storePath, exists: true, olderVersion: error.found };
    if (options.json) printJson(io, { store: state, controls, deletedCopies: deleted });
    else io.stdout(formatControls(controls, state, deleted));
    return 0;
  }
  try {
    const controls = store === undefined ? emptyControls(project) : projectControls(store);
    const deleted = store === undefined || controls.restriction !== null ? null : store.deletions();
    const state = { path: ctx.storePath, exists: store !== undefined };
    if (options.json) printJson(io, { store: state, controls, deletedCopies: deleted });
    else io.stdout(formatControls(controls, state, store === undefined ? [] : deleted));
    return 0;
  } finally {
    store?.close();
  }
}
