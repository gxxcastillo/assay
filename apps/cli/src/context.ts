import {
  ProjectRestrictedError,
  StoreNeedsUpgradeError,
  checkOlderStoreAccess,
  openExistingStore,
  openStore,
} from "@assay/store";
import type { AccessOperation, Store } from "@assay/store";
import type { Io } from "./io";
import { loadProject, storePathFor } from "./project";
import type { Project } from "./project";

// What every command that reads or writes the project's store starts from: which project, which
// store file, and how to open it.

export const printJson = (io: Io, value: unknown): void => io.stdout(`${JSON.stringify(value, null, 2)}\n`);

export interface Context {
  readonly project: Project;
  readonly storePath: string;
}

export function context(
  io: Io,
  options: { readonly config: string | undefined; readonly store: string | undefined },
): Context {
  const project = loadProject(io, options.config);
  return { project, storePath: storePathFor(io, project, options.store) };
}

/** Opens the project's store for writing, creating it (and upgrading an older one in place) as needed. */
export function openOwn(ctx: Context): Store {
  return openStore({ project: ctx.project.config.project, path: ctx.storePath });
}

/**
 * Opens the store without creating or initializing anything; `undefined` when the project has none
 * yet. A blank or foreign file at the path is refused as "not an Assay store", never initialized. A
 * store written by an older Assay is refused with `StoreNeedsUpgradeError`: this handle never writes.
 */
export function openExisting(ctx: Context): Store | undefined {
  return openExistingStore({ project: ctx.project.config.project, path: ctx.storePath });
}

/**
 * Refuses, with the project's own reason, a restricted project whose store is older than this build,
 * without upgrading it: the restriction is read from the file as it is. A store that is not older, or
 * not there, is left to the caller.
 */
function refuseOlderStoreIfRestricted(ctx: Context, operation: AccessOperation): void {
  const decision = checkOlderStoreAccess(
    { project: ctx.project.config.project, path: ctx.storePath },
    operation,
  );
  if (decision !== undefined && !decision.allowed) {
    throw new ProjectRestrictedError(decision.project, decision.operation, decision.reason);
  }
}

/**
 * Opens an existing store for a command that writes to it, never creating one: `undefined` when the
 * project has none. A store written by an older Assay is upgraded in place (the step only adds
 * tables; no record changes), because a command that writes is the point at which that happens.
 * With `operation`, a restricted project is refused first, before the older store is upgraded.
 */
export function openExistingForWrite(ctx: Context, operation?: AccessOperation): Store | undefined {
  try {
    return openExisting(ctx);
  } catch (error) {
    if (error instanceof StoreNeedsUpgradeError) {
      if (operation !== undefined) refuseOlderStoreIfRestricted(ctx, operation);
      return openOwn(ctx);
    }
    throw error;
  }
}

/**
 * Opens an existing store for a command that may or may not end up writing (`run` stores only when
 * the runner left something). A store written by an older Assay is not upgraded here and is reported
 * as `undefined`, as if there were none yet: the command's own `openOwn` upgrades it at the first
 * write, so a refusal or a run that stores nothing leaves it as it was. A restricted project is
 * refused first, from the file as it is.
 */
export function openExistingOrOlder(ctx: Context, operation: AccessOperation): Store | undefined {
  try {
    return openExisting(ctx);
  } catch (error) {
    if (error instanceof StoreNeedsUpgradeError) {
      refuseOlderStoreIfRestricted(ctx, operation);
      return undefined;
    }
    throw error;
  }
}
