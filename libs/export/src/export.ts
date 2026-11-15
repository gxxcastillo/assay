import { evaluateDispatch } from "@assay/adapter-contract";
import type { Store } from "@assay/store";
import { assembleBundle, requireSelection } from "./bundle";
import { bundleDigest, checkLocalDestination, serializeBundle, writeLocal } from "./deliver";
import { ExportRefusedError, HostedTransportNotImplementedError } from "./errors";
import type { EvidenceBundle, ExportDestination, ExportResult, ExportSelection } from "./types";

/**
 * Builds the bundle for a selection without delivering it. Refuses, with the stored reason, while the
 * project is restricted (`ProjectRestrictedError`), before anything is read.
 */
export async function buildBundle(store: Store, selection: ExportSelection): Promise<EvidenceBundle> {
  store.requireAccess("export");
  return assembleBundle(store, selection);
}

/** What a hosted destination is told: refused with every reason that applies, or, when none does, not implemented. Never returns. */
function refuseHosted(store: Store, destination: Extract<ExportDestination, { kind: "hosted" }>): never {
  const access = store.checkAccess("export");
  const enabled = store.destinations().some((d) => d.destination === destination.name);
  const decision = evaluateDispatch({
    operation: "export",
    permission: access.allowed
      ? { allowed: true }
      : { allowed: false, reason: `the project is access-restricted: ${access.reason}` },
    destination: { kind: "hosted", name: destination.name, optedIn: enabled },
    canSpend: false,
  });
  if (!decision.allowed) {
    throw new ExportRefusedError(decision.refusals, access.allowed ? undefined : access);
  }
  throw new HostedTransportNotImplementedError(destination.name);
}

/**
 * The refusal for a restricted project, given before any selection is resolved or any evidence read:
 * `ProjectRestrictedError` with the stored reason for a local destination, `ExportRefusedError` with
 * every reason together for a hosted one. A caller that finds the project restricted calls this and
 * never builds a selection; it throws whenever the project is restricted (and, for a hosted
 * destination, always, since nothing hosted is sent in this build). Reads no evidence.
 */
export function requireExportAccess(store: Store, destination: ExportDestination): void {
  if (destination.kind === "hosted") refuseHosted(store, destination);
  store.requireAccess("export");
}

/**
 * Exports evidence from a project's store to a destination, in this order, each step refusing
 * before the next:
 *
 * 1. The project's access restriction, for every destination and any selection (even an empty one).
 *    A restricted project is refused with the reason stored with the restriction
 *    (`ProjectRestrictedError` for a local destination; `ExportRefusedError`, which reports every
 *    reason together, for a hosted one), and nothing is read or written.
 * 2. A hosted destination needs the project's opt-in for that destination, which is off by default
 *    and held in the store (`store.enableDestination`). Without it: `ExportRefusedError`. With it:
 *    `HostedTransportNotImplementedError`, because no hosted transport exists. Nothing is ever sent.
 *    (Steps 1 and 2 are `requireExportAccess`.)
 * 3. The selection must name something (`ExportSelectionError`); nothing is read.
 * 4. A local destination must be a usable path (`ExportDestinationError`): outside every repository,
 *    not an existing file unless overwriting.
 * 5. The bundle is built (see `EvidenceBundle`) and written atomically, owner-only.
 *
 * The bundle holds the selected records exactly as stored, with all their versions and relationships,
 * and an artifact section stating, for every artifact the records name, its custody and whether its
 * bytes can be had now. Artifact bytes are never exported, so the bundle claims to be self-contained
 * only when it names no artifact.
 */
export async function exportEvidence(
  store: Store,
  selection: ExportSelection,
  destination: ExportDestination,
): Promise<ExportResult> {
  // A restricted project is refused before anything else, whatever the destination or the selection.
  if (destination.kind === "hosted") refuseHosted(store, destination);
  store.requireAccess("export");
  requireSelection(selection);

  const path = checkLocalDestination(destination);
  const bundle = await assembleBundle(store, selection);
  const bytes = writeLocal(path, serializeBundle(bundle), destination.overwrite === true);
  return { bundle, digest: bundleDigest(bundle), delivery: { kind: "local", path, bytes } };
}
