import {
  emptyListing,
  inspectAssessment,
  inspectRun,
  listProject,
  resolveSubject,
  summarizeImport,
} from "@assay/inspect";
import { openExistingStore, openStore } from "@assay/store";
import type { Store } from "@assay/store";
import { CliError, EXIT } from "./errors";
import { formatAssessment, formatImport, formatListing, formatRun } from "./format";
import type { Io } from "./io";
import { loadAdapter, loadProject, sourceLocation, storePathFor } from "./project";
import type { Project } from "./project";

// One function per command. Each reads its options, finds the project, calls the libraries, and
// prints. The rules (identity, conflicts, access, verification, counting) are all in the libraries.

export interface Options {
  readonly config: string | undefined;
  readonly store: string | undefined;
  readonly json: boolean;
  readonly arm: string | undefined;
  readonly artifacts: boolean;
  readonly members: boolean;
  readonly trials: boolean;
  readonly reason: string | undefined;
}

const printJson = (io: Io, value: unknown): void => io.stdout(`${JSON.stringify(value, null, 2)}\n`);

interface Context {
  readonly project: Project;
  readonly storePath: string;
}

function context(io: Io, options: Options): Context {
  const project = loadProject(io, options.config);
  return { project, storePath: storePathFor(io, project, options.store) };
}

function openOwn(ctx: Context): Store {
  return openStore({ project: ctx.project.config.project, path: ctx.storePath });
}

/**
 * Opens the store without creating or initializing anything; `undefined` when the project has none
 * yet. A blank or foreign file at the path is refused as "not an Assay store", never initialized.
 */
function openExisting(ctx: Context): Store | undefined {
  return openExistingStore({ project: ctx.project.config.project, path: ctx.storePath });
}

export async function importCommand(io: Io, options: Options, source: string): Promise<number> {
  const ctx = context(io, options);
  // The adapter and the source are checked before the store is touched, so a refusal leaves no store behind.
  const adapter = await loadAdapter(ctx.project);
  const location = sourceLocation(io, ctx.project, source);
  const output = await adapter.import({
    project: ctx.project.config.project,
    location,
    importedAt: io.now().toISOString(),
  });
  const store = openOwn(ctx);
  try {
    const summary = summarizeImport(store.importRecords(output.records));
    if (options.json) {
      printJson(io, {
        project: store.project,
        store: store.path,
        adapter: { name: adapter.name, version: adapter.version, system: adapter.system },
        location,
        sourceVersion: output.sourceVersion,
        ...summary,
      });
    } else {
      io.stdout(
        formatImport(summary, {
          project: store.project,
          system: adapter.system,
          sourceVersion: output.sourceVersion,
          location,
          store: store.path,
        }),
      );
    }
    return summary.conflicts > 0 ? EXIT.conflicts : 0;
  } finally {
    store.close();
  }
}

export async function listCommand(io: Io, options: Options): Promise<number> {
  const ctx = context(io, options);
  const store = openExisting(ctx);
  try {
    const listing = store === undefined ? emptyListing(ctx.project.config.project) : listProject(store);
    if (options.json)
      printJson(io, { store: { path: ctx.storePath, exists: store !== undefined }, ...listing });
    else io.stdout(formatListing(listing, { path: ctx.storePath, exists: store !== undefined }));
    return 0;
  } finally {
    store?.close();
  }
}

export async function showCommand(io: Io, options: Options, what: string): Promise<number> {
  const ctx = context(io, options);
  const store = openExisting(ctx);
  if (store === undefined) {
    throw new CliError(
      EXIT.notFound,
      `nothing to show: project ${ctx.project.config.project} has no store at ${ctx.storePath}`,
      "import a source first with `assay import`",
    );
  }
  try {
    const subject = resolveSubject(store, what);
    if (subject.kind === "assessment") {
      if (options.arm !== undefined) {
        throw new CliError(
          EXIT.usage,
          "--arm selects an arm of a run; an assessment already belongs to one arm",
        );
      }
      const detail = inspectAssessment(store, subject.id);
      if (options.json) printJson(io, detail);
      else io.stdout(formatAssessment(detail, { members: options.members }));
      return 0;
    }
    const report = await inspectRun(store, subject.ref, {
      ...(options.arm === undefined ? {} : { armId: options.arm }),
      ...(subject.select === undefined ? {} : { select: subject.select }),
    });
    if (options.json) printJson(io, report);
    else
      io.stdout(
        formatRun(report, { artifacts: options.artifacts, members: options.members, trials: options.trials }),
      );
    return 0;
  } finally {
    store.close();
  }
}

export async function restrictCommand(io: Io, options: Options): Promise<number> {
  if (options.reason === undefined || options.reason.trim() === "") {
    throw new CliError(EXIT.usage, "restrict needs a reason: assay restrict --reason <text>");
  }
  const ctx = context(io, options);
  const store = openOwn(ctx);
  try {
    store.restrict(options.reason);
    const restriction = store.restriction();
    if (options.json) printJson(io, { project: store.project, restricted: true, ...restriction });
    else {
      io.stdout(
        `project ${store.project} is now access-restricted: ${restriction?.reason ?? options.reason}\n` +
          "list and show refuse to display its evidence until the restriction is lifted (assay unrestrict)\n",
      );
    }
    return 0;
  } finally {
    store.close();
  }
}

export async function unrestrictCommand(io: Io, options: Options): Promise<number> {
  const ctx = context(io, options);
  const store = openExisting(ctx);
  try {
    const was = store?.restriction();
    store?.lift();
    if (options.json)
      printJson(io, {
        project: ctx.project.config.project,
        restricted: false,
        wasRestricted: was !== undefined,
      });
    else {
      io.stdout(
        was === undefined
          ? `project ${ctx.project.config.project} was not restricted\n`
          : `project ${ctx.project.config.project} is no longer access-restricted (it was: ${was.reason})\n`,
      );
    }
    return 0;
  } finally {
    store?.close();
  }
}
