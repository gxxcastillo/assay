import {
  IncompatibleContractError,
  InvalidAdapterError,
  SourceFormatError,
  isAssessRefused,
  isRunRefused,
  isUnsupportedSourceVersion,
} from "@assay/adapter-contract";
import type { Refusal } from "@assay/adapter-contract";
import {
  ArtifactsNotVerifiedError,
  AssessNotOfferedError,
  AssessmentIdentityTakenError,
  AssessmentNotStoredError,
  BasisNotFoundError,
  DispatchRefusedError,
  EvidenceNotUsableError,
  InvalidAssessOutputError,
  InvalidAssessmentRequestError,
} from "@assay/assess";
import { AssessmentNotFoundError } from "@assay/compare";
import {
  ExportDestinationError,
  ExportRefusedError,
  ExportSelectionError,
  HostedTransportNotImplementedError,
} from "@assay/export";
import {
  InvalidRunOutputError,
  InvalidRunRequestError,
  ReplayRefusedError,
  ReplaySourceError,
  RunDispatchRefusedError,
  RunEvidenceNotImportedError,
  RunModeNotOfferedError,
  RunNotOfferedError,
  RunNotStoredError,
  RunnerFailedError,
  replayRecordsAdded,
} from "@assay/run";
import type { ReplayImport, SpendKnowledge } from "@assay/run";
import {
  AmbiguousSubjectError,
  RunNotFoundError,
  SubjectNotFoundError,
  UnknownArmError,
} from "@assay/inspect";
import {
  ArtifactNotStoredError,
  ImportRejectedError,
  NotAStoreError,
  NotAssayCopyError,
  ProjectRestrictedError,
  StoreBusyError,
  StoreLocationError,
  StoreNeedsUpgradeError,
  StoreProjectMismatchError,
  UnsupportedStoreVersionError,
} from "@assay/store";
import type { OperationUsage } from "@assay/records";
import { CliError, EXIT } from "./errors";
import { describeUsage } from "./format-rescore";

const bullets = (items: readonly string[]): string[] => items.map((item) => `  - ${item}`);

/** A refusal's message: a headline, then every reason on a line of its own, so none is hidden behind another. */
const withReasons = (headline: string, reasons: readonly string[]): string =>
  [headline, ...bullets(reasons)].join("\n");

/**
 * What to say when a hosted destination has not been enabled: the opt-in is the project's own, off by
 * default, and given by a command, never implied by anything else.
 */
function optInHint(refusals: readonly Refusal[]): string {
  const reason = refusals.find((r) => r.check === "destination_opt_in")?.reason ?? "";
  const quoted = /hosted destination ("(?:[^"\\]|\\.)*")/.exec(reason)?.[1];
  let name = "<name>";
  try {
    if (quoted !== undefined) name = JSON.parse(quoted) as string;
  } catch {
    // keep the placeholder
  }
  return `hosted destinations are off by default; \`assay destination enable ${name}\` opts this project in, and only if you accept evidence going there.`;
}

/** Every reason a dispatch was refused, and what the person can do about each kind. */
function dispatchRefusal(error: {
  readonly operation: string;
  readonly refusals: readonly Refusal[];
  readonly denial: { readonly protocol: readonly { readonly where: string; readonly reason: string }[] };
  readonly restricted: boolean;
  readonly protocolRefused: boolean;
}): CliError {
  // Each reason of the gate on a line of its own; the protocol statements behind a permission refusal
  // are listed under it, each with where it was made.
  const reasons = error.refusals.map((r) =>
    r.check === "permission" && error.denial.protocol.length > 0
      ? [
          `${r.check}: ${r.reason}`,
          ...error.denial.protocol.map((s) => `    stated in ${s.where}: ${s.reason}`),
        ].join("\n")
      : `${r.check}: ${r.reason}`,
  );
  const checks = new Set(error.refusals.map((r) => r.check));
  const hints: string[] = [];
  if (error.restricted) {
    hints.push("run `assay unrestrict` if you are allowed to lift the restriction.");
  }
  if (error.protocolRefused) {
    hints.push(
      "the protocol is the project's and Assay reads it from the evidence; it is not overridden here.",
    );
  }
  if (checks.has("destination_opt_in")) hints.push(optInHint(error.refusals));
  if (checks.has("spend_authorization") || checks.has("spend_cap")) {
    hints.push(
      error.operation === "run"
        ? "a live run needs --authorize-spend and --spend-cap <usd> together; pass them only if you mean to spend money."
        : "pass --authorize-spend (and --spend-cap <usd>) only if you mean to spend money.",
    );
  }
  if (checks.has("spend_control")) {
    hints.push("the adapter cannot honor a spend cap, so it is refused rather than run uncapped.");
  }
  hints.push("nothing was run or stored.");
  return new CliError(
    error.restricted ? EXIT.restricted : EXIT.refused,
    withReasons(`${error.operation} refused, ${plural(reasons.length, "reason")}:`, reasons),
    hints.join(" "),
  );
}

/**
 * What to say about money when a result could not be stored after the adapter ran: the usage it
 * reported was incurred whatever happens to the records. `details` carries it to `--json`.
 */
function afterRun(usage: OperationUsage | undefined): { note: string; details?: { usage: OperationUsage } } {
  if (usage === undefined) return { note: "nothing was stored." };
  return {
    note:
      usage.calls === 0
        ? "the adapter reported no calls; nothing was stored."
        : `usage was incurred but nothing was stored: ${describeUsage(usage)}.`,
    details: { usage },
  };
}

/**
 * What to say about money once a runner was called and the result could not be taken in: the usage it
 * reported was incurred whatever happens to the records; with none, a live run's spend is unknown,
 * never zero. `details` carries the same facts to `--json`.
 */
function afterRunner(know: SpendKnowledge & { readonly locations?: readonly string[] }): {
  note: string;
  details: Record<string, unknown>;
} {
  const where =
    know.locations === undefined || know.locations.length === 0
      ? ""
      : ` Files it reported: ${know.locations.join("; ")}.`;
  const details = {
    ...(know.usage === undefined ? {} : { usage: know.usage }),
    spendUnknown: know.spendUnknown,
    ...(know.locations === undefined ? {} : { locations: know.locations }),
  };
  if (know.usage !== undefined) {
    return { note: `usage was incurred: ${describeUsage(know.usage)}.${where}`, details };
  }
  return {
    note: know.spendUnknown
      ? `the run's spend is UNKNOWN, not zero: the runner was dispatched live and reported no usage; check the provider's own records.${where}`
      : `a run in this mode cannot have spent.${where}`,
    details,
  };
}

const plural = (n: number, one: string): string => `${n} ${n === 1 ? one : `${one}s`}`;

/**
 * What a replay left in the store before it failed: its earlier runs are imported before the runner is
 * called, so they remain. Empty for a run that is not a replay.
 */
function replayNote(imported: readonly ReplayImport[]): string {
  if (imported.length === 0) return "";
  const added = replayRecordsAdded(imported);
  const there = imported.reduce((sum, r) => sum + r.report.unchanged, 0);
  return added === 0
    ? " The earlier runs named in --replay-from were already stored; nothing was added."
    : ` The earlier runs named in --replay-from were imported before the runner was called and remain stored (${plural(added, "record")} added, ${there} already stored).`;
}

/** The same facts for `--json`: each earlier run a replay had imported and what the store did with it. */
const replayDetails = (
  imported: readonly ReplayImport[],
): { replayImported?: { location: string; stored: number; unchanged: number; conflicts: number }[] } =>
  imported.length === 0
    ? {}
    : {
        replayImported: imported.map((r) => ({
          location: r.location,
          stored: r.report.stored,
          unchanged: r.report.unchanged,
          conflicts: r.report.conflicts,
        })),
      };

/**
 * Sorts whatever a library threw into the message and exit code the person sees. Every refusal the
 * libraries make has its own code; anything else is reported as an internal error with its message.
 */
export function toCliError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  const message = error instanceof Error ? error.message : String(error);

  if (error instanceof DispatchRefusedError) return dispatchRefusal(error);
  if (error instanceof ArtifactsNotVerifiedError) {
    return new CliError(
      EXIT.refused,
      withReasons(
        `rescore refused: ${plural(error.problems.length, "saved output")} not as recorded:`,
        error.problems.map((p) => `${p.artifact} (trial ${p.trial}) is ${p.availability}: ${p.reason}`),
      ),
      "the saved outputs must be exactly the files that were imported; restore them. Nothing was scored or stored.",
    );
  }
  if (error instanceof EvidenceNotUsableError) {
    return new CliError(
      EXIT.refused,
      withReasons("rescore refused: the saved evidence cannot be reassessed:", error.problems),
      "nothing was scored or stored.",
    );
  }
  if (error instanceof AssessmentIdentityTakenError) {
    const { note, details } = afterRun(error.usage);
    return new CliError(
      EXIT.refused,
      withReasons(
        "rescore refused: this assessment already exists with different content, so nothing was stored:",
        error.identities,
      ),
      `use another --label (or another evaluator revision) for a different result; a rescore never adds a second version. ${error.afterRun ? `The adapter had already run: ${note}` : "The adapter was not run."}`,
      details === undefined ? undefined : { details },
    );
  }
  if (error instanceof AssessmentNotStoredError) {
    const { note, details } = afterRun(error.usage);
    return new CliError(
      EXIT.store,
      message,
      `the adapter had already run: ${note}`,
      details === undefined ? undefined : { details },
    );
  }
  if (isAssessRefused(error)) {
    return new CliError(
      EXIT.refused,
      message,
      "the adapter refused before scoring anything; nothing was stored.",
    );
  }
  // An output that changed between verification and the scorer reading it (named, as the adapter may hold another copy of the class).
  if (error instanceof Error && error.name === "ArtifactReadError") {
    return new CliError(
      EXIT.refused,
      `rescore refused: ${message}`,
      "a saved output changed while it was being read; restore it. Nothing was stored.",
    );
  }
  if (error instanceof InvalidAssessmentRequestError) {
    return new CliError(
      EXIT.usage,
      withReasons("the rescore request is not valid:", error.problems),
      "nothing was read or stored.",
    );
  }
  if (error instanceof BasisNotFoundError) return new CliError(EXIT.notFound, message);
  if (error instanceof AssessNotOfferedError) {
    return new CliError(
      EXIT.adapter,
      message,
      "the adapter declares no assess operation; add one to the project's adapter to rescore.",
    );
  }
  if (error instanceof InvalidAssessOutputError) {
    const { note, details } = afterRun(error.usage);
    return new CliError(
      EXIT.adapter,
      withReasons(
        `adapter ${JSON.stringify(error.adapter)} returned an assessment Assay cannot accept (${plural(error.problems.length, "problem")}):`,
        error.problems,
      ),
      `this is a fault in the adapter's assess, not in the evidence. ${note}`,
      details === undefined ? undefined : { details },
    );
  }
  if (error instanceof RunDispatchRefusedError) return dispatchRefusal(error);
  if (error instanceof InvalidRunRequestError) {
    return new CliError(
      EXIT.usage,
      withReasons("the run request is not valid:", error.problems),
      "nothing was read, run, or stored.",
    );
  }
  if (error instanceof RunNotOfferedError) {
    return new CliError(
      EXIT.adapter,
      message,
      "the adapter declares no run operation; add one to the project's adapter, or use the runner directly and `assay import` its files.",
    );
  }
  if (error instanceof RunModeNotOfferedError) {
    return new CliError(
      EXIT.refused,
      message,
      "nothing was run or stored. A live mode exists only for an adapter that declares it can spend.",
      { details: { offered: error.offered } },
    );
  }
  if (error instanceof ReplaySourceError) {
    const inner = toCliError(error.cause);
    // A conflict is an import that conflicts with earlier evidence (9); anything else is the source's
    // or the adapter's own fault, with the code the cause has.
    const code =
      error.conflicts > 0 ? EXIT.conflicts : inner.code === EXIT.internal ? EXIT.source : inner.code;
    return new CliError(
      code,
      message,
      `nothing was run.${
        error.conflicts > 0
          ? " The conflicting version was kept beside the first-stored one; nothing was overwritten."
          : ""
      }${replayNote(error.replayImported) || (error.conflicts > 0 ? "" : " Nothing was written.")}`,
      {
        details: {
          location: error.location,
          conflicts: error.conflicts,
          ...replayDetails(error.replayImported),
        },
      },
    );
  }
  if (error instanceof ReplayRefusedError) {
    return new CliError(
      EXIT.refused,
      message,
      `the adapter refused before running anything, so nothing was run.${replayNote(error.replayImported)}`,
      { details: replayDetails(error.replayImported) },
    );
  }
  if (isRunRefused(error)) {
    return new CliError(
      EXIT.refused,
      message,
      "the adapter refused before running anything; nothing was run or stored.",
    );
  }
  if (error instanceof RunnerFailedError) {
    const { note, details } = afterRunner(error);
    return new CliError(
      EXIT.adapter,
      message,
      `this is a fault in the adapter's runner, not in the evidence. None of the run's records were stored; any files it wrote are where it writes them${error.output === undefined ? "" : ` (under ${error.output})`} and can be imported directly. ${note}${replayNote(error.replayImported)}`,
      { details: { ...details, mode: error.mode, ...replayDetails(error.replayImported) } },
    );
  }
  if (error instanceof InvalidRunOutputError) {
    const { note, details } = afterRunner(error);
    return new CliError(
      EXIT.adapter,
      withReasons(
        `adapter ${JSON.stringify(error.adapter)} returned a run result Assay cannot accept (${plural(error.problems.length, "problem")}):`,
        error.problems,
      ),
      `this is a fault in the adapter's run. None of the run's records were stored. ${note}${replayNote(error.replayImported)}`,
      { details: { ...details, ...replayDetails(error.replayImported) } },
    );
  }
  if (error instanceof RunEvidenceNotImportedError) {
    const { note, details } = afterRunner(error);
    return new CliError(
      EXIT.adapter,
      withReasons(
        `the run's files cannot be taken into the history${error.location === undefined ? "" : ` (${error.location})`}:`,
        error.problems,
      ),
      `the runner ran, but what it left is not what its adapter's import reads. None of the run's records were stored; try \`assay import\` on the files. ${note}${replayNote(error.replayImported)}`,
      { details: { ...details, ...replayDetails(error.replayImported) } },
    );
  }
  if (error instanceof RunNotStoredError) {
    const { note, details } = afterRunner(error);
    const inner = toCliError(error.cause);
    return new CliError(
      inner.code === EXIT.internal ? EXIT.store : inner.code,
      message,
      `the runner had already run, and none of its records were stored. ${note}${replayNote(error.replayImported)}`,
      { details: { ...details, ...replayDetails(error.replayImported) } },
    );
  }
  if (error instanceof IncompatibleContractError) {
    return new CliError(
      EXIT.adapter,
      message,
      "nothing was read or stored; update the adapter or this Assay so the contract versions agree",
    );
  }
  if (error instanceof InvalidAdapterError) return new CliError(EXIT.adapter, message);
  if (isUnsupportedSourceVersion(error)) {
    return new CliError(
      EXIT.source,
      message,
      "nothing was stored; the source is of a version the adapter does not read",
    );
  }
  // By name as well as class: an adapter built against another copy of the contract package throws its own.
  if (error instanceof SourceFormatError || (error instanceof Error && error.name === "SourceFormatError")) {
    return new CliError(EXIT.source, message);
  }
  if (error instanceof ImportRejectedError) {
    return new CliError(
      EXIT.adapter,
      message,
      "the adapter produced records the store refuses; this is a fault in the adapter, not in the source",
    );
  }
  if (error instanceof ProjectRestrictedError) {
    return new CliError(
      EXIT.restricted,
      message,
      `evidence is not ${error.operation === "export" ? "exported" : "shown"} while the project is restricted; run \`assay unrestrict\` if you are allowed to lift it`,
    );
  }
  if (error instanceof UnsupportedStoreVersionError) return new CliError(EXIT.store, message);
  if (error instanceof StoreNeedsUpgradeError) {
    return new CliError(
      EXIT.store,
      message,
      "nothing was changed. A command that writes upgrades the store in place and adds only tables, so no record or id changes: run `assay import <source>` again (a repeat import stores nothing new) or `assay unrestrict`, then run this again. An older Assay cannot read the store afterwards, so copy the file first if you may need one.",
      { details: { storeVersion: error.found } },
    );
  }
  if (error instanceof ExportSelectionError) {
    return new CliError(
      EXIT.usage,
      withReasons("the export selection is not usable:", error.problems),
      "nothing was read or written.",
    );
  }
  if (error instanceof ExportRefusedError) {
    const reasons = error.refusals.map((r) => `${r.check}: ${r.reason}`);
    return new CliError(
      error.restricted ? EXIT.restricted : EXIT.refused,
      withReasons(`export refused, ${plural(reasons.length, "reason")}:`, reasons),
      [
        ...(error.restricted ? ["run `assay unrestrict` if you are allowed to lift the restriction."] : []),
        ...(error.refusals.some((r) => r.check === "destination_opt_in") ? [optInHint(error.refusals)] : []),
        "nothing was read or sent.",
      ].join(" "),
    );
  }
  if (error instanceof HostedTransportNotImplementedError) {
    return new CliError(
      EXIT.refused,
      message,
      "the project's opt-in is recorded, but this build has no hosted transport and no network code: nothing was read, written, or sent. Export to a local file with --to.",
      { details: { destination: error.destination, implemented: false } },
    );
  }
  if (error instanceof ExportDestinationError) {
    return new CliError(
      EXIT.refused,
      message,
      "nothing was read from the store and nothing was written. --overwrite replaces an existing file; --allow-inside-repository writes inside a repository on purpose.",
      { details: { path: error.path } },
    );
  }
  if (error instanceof ArtifactNotStoredError) {
    return new CliError(
      EXIT.notFound,
      message,
      "artifact ids are printed by `assay show <run> --artifacts`; nothing was changed.",
    );
  }
  if (error instanceof NotAssayCopyError) {
    return new CliError(
      EXIT.refused,
      message,
      "Assay deletes only its own captured copies; a referenced artifact is the project's own file and stays where the project keeps it.",
      { details: { artifact: error.artifact } },
    );
  }
  if (
    error instanceof NotAStoreError ||
    error instanceof StoreProjectMismatchError ||
    error instanceof StoreLocationError
  ) {
    return new CliError(EXIT.store, message);
  }
  if (error instanceof StoreBusyError) {
    return new CliError(
      EXIT.store,
      message,
      "imports are idempotent, so the command can simply be run again",
    );
  }
  if (
    error instanceof AssessmentNotFoundError ||
    error instanceof RunNotFoundError ||
    error instanceof SubjectNotFoundError ||
    error instanceof UnknownArmError
  ) {
    return new CliError(EXIT.notFound, message);
  }
  if (error instanceof AmbiguousSubjectError) {
    return new CliError(EXIT.notFound, message, "give a record id (or a longer prefix of one) to be exact");
  }
  return new CliError(EXIT.internal, message);
}
