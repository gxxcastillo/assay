import { defineAdapter, parseAssessOutput } from "@assay/adapter-contract";
import type {
  Adapter,
  AssessDeclaration,
  AssessOutput,
  AssessRequest,
  Destination,
} from "@assay/adapter-contract";
import { digestJson, identityKey, operationUsageProblems, recordId, validateRecord } from "@assay/records";
import type {
  AnyRecord,
  AssessmentRecord,
  EvaluationRecord,
  OperationUsage,
  ReassessmentAttempt,
  RecordId,
} from "@assay/records";
import type { Store } from "@assay/store";
import { attemptProblems, attemptRecord } from "./attempt";
import type { AttemptInput } from "./attempt";
import {
  AssessNotOfferedError,
  AssessmentIdentityTakenError,
  AssessmentNotStoredError,
  InvalidAssessOutputError,
  InvalidAssessmentRequestError,
} from "./errors";
import { frozenCopy, handedTrials, loadEvidence, readBasis, verifyOutputs } from "./evidence";
import type { Basis, Evidence } from "./evidence";
import { dispatchGate, optedInOf } from "./gate";
import { protocolStatements } from "./protocol";
import type { AssessmentOutcome, RecordAssessmentRequest, RescoreRequest } from "./types";

// `rescore` and `recordAssessment`. Both follow one order: access, the saved assessment and its run, the
// protocol, the dispatch gate, the rest of the saved evidence, verification of the outputs the scorer
// would read, a check that the new assessment's identity is not already held by a different result (as
// far as that can be known before the adapter runs), then (for `rescore`) the adapter, a check of what
// it returned, and one atomic import with an attempt record. Nothing is written before the last step,
// the saved evidence is never touched, and the original assessment and its evaluations stay exactly as
// they were. An error after the adapter returned carries the usage it reported, since money may have
// been spent for nothing stored.

const NOT_SPENDING: AssessDeclaration = { canSpend: false };

interface Prepared {
  readonly evidence: Evidence;
  readonly declaration: AssessDeclaration;
  readonly attempt: AttemptInput;
  readonly request: AssessRequest;
}

function requestProblems(request: RescoreRequest): string[] {
  const problems: string[] = [];
  if (typeof request.assessment !== "string" || request.assessment.trim() === "")
    problems.push("assessment must be a record id");
  if (typeof request.label !== "string" || request.label.trim() === "")
    problems.push("label must be non-blank");
  if (typeof request.evaluator?.id !== "string" || request.evaluator.id.trim() === "") {
    problems.push("evaluator.id must be non-blank");
  }
  if (request.spend?.capUsd !== undefined && !(request.spend.capUsd >= 0)) {
    problems.push("spend.capUsd must not be negative");
  }
  return problems;
}

// The part of every dispatch that comes before any evidence beyond the assessment and its run is
// examined, and before any file is touched: access, then the saved assessment (`BasisNotFoundError`),
// then the protocol statements in it and its run, then the gate with every reason that applies.
// Throws `DispatchRefusedError` when it says no. It judges the declaration it is given, so a caller
// with no `assess` to declare passes `NOT_SPENDING` and learns only what permission says.
function permit(
  store: Store,
  operation: string,
  declaration: AssessDeclaration,
  request: Pick<RescoreRequest, "assessment" | "spend" | "optedInDestinations">,
): { readonly read: Basis; readonly destination: Destination } {
  const access = store.checkAccess("assess");
  const optedIn = optedInOf(store, request.optedInDestinations);
  if (!access.allowed) {
    // Evidence cannot be read while restricted, so the protocol is unknown; every other reason still counts.
    dispatchGate({
      operation,
      declaration,
      access,
      protocol: [],
      spend: request.spend,
      optedInDestinations: optedIn,
    });
  }
  // The protocol is stated in the assessment and its run, so they are read, and the gate decided,
  // before anything else about the evidence is examined or any file is touched.
  const read = readBasis(store, request.assessment);
  const { destination } = dispatchGate({
    operation,
    declaration,
    access,
    protocol: protocolStatements(read.run?.record, read.basis.record),
    spend: request.spend,
    optedInDestinations: optedIn,
  });
  return { read, destination };
}

/**
 * Refuses, as a rescore would, when the project is restricted or the evidence's own protocol forbids a
 * generic rescore; returns quietly otherwise. It reads the saved assessment and its run and nothing
 * else, runs no adapter, and writes nothing. For a caller that has no adapter to hand (the module
 * could not be loaded, say) and still owes the person the stronger fact: the protocol forbids it
 * whatever the adapter could do. Throws `DispatchRefusedError` (permission only: what an adapter
 * would declare is not known here) or `BasisNotFoundError`.
 */
export function requireRescorePermitted(store: Store, request: Pick<RescoreRequest, "assessment">): void {
  permit(store, "rescore", NOT_SPENDING, request);
}

interface Identity {
  readonly name: string;
  readonly version: string;
  readonly system: string;
}

function attemptInputOf(
  store: Store,
  operation: "assess" | "record",
  identity: Identity,
  declaration: AssessDeclaration,
  request: RescoreRequest,
): AttemptInput {
  return {
    project: store.project,
    system: identity.system,
    adapter: { name: identity.name, version: identity.version },
    assessedAt: request.assessedAt,
    operation,
    basis: request.assessment,
    // Judged below, when the gate has said where evidence would go.
    destination: { kind: "local" },
    declaration,
    spend: request.spend,
    artifacts: [],
    evaluator: request.evaluator,
    settings: request.settings ?? {},
    label: request.label,
  };
}

/** The request's form, judged before anything is read, on every path (an adapter with no `assess` too). */
function requireWellFormed(attempt: AttemptInput, request: RescoreRequest): void {
  const problems = [...requestProblems(request), ...attemptProblems(attempt)];
  if (problems.length > 0) throw new InvalidAssessmentRequestError(problems);
}

async function prepare(
  store: Store,
  operation: "assess" | "record",
  identity: Identity,
  declaration: AssessDeclaration,
  request: RescoreRequest,
): Promise<Prepared> {
  const attempt = attemptInputOf(store, operation, identity, declaration, request);
  requireWellFormed(attempt, request);

  const { read, destination } = permit(
    store,
    operation === "assess" ? "rescore" : "recordAssessment",
    declaration,
    request,
  );
  const evidence = loadEvidence(store, read);

  const verified = await verifyOutputs(evidence);
  const trials = handedTrials(evidence, verified);
  const artifacts = [...verified.keys()].sort();
  if (operation === "assess") requireIdentityNotTakenBeforeDispatch(store, evidence, request, artifacts);
  return {
    evidence,
    declaration,
    attempt: { ...attempt, destination, artifacts },
    request: {
      project: store.project,
      assessedAt: request.assessedAt,
      label: request.label,
      evaluator: frozenCopy(request.evaluator),
      settings: frozenCopy(request.settings ?? {}),
      run: { id: evidence.run.id, record: frozenCopy(evidence.run.record) },
      basis: { id: evidence.basis.id, record: frozenCopy(evidence.basis.record) },
      trials,
      ...(declaration.canSpend && request.spend?.authorized === true
        ? { spend: request.spend.capUsd === undefined ? {} : { capUsd: request.spend.capUsd } }
        : {}),
    },
  };
}

/**
 * Refuses before anything is dispatched when the new assessment's identity is already held by the
 * result of a different rescore. The identity is the run, arm, evaluator id and revision, and label;
 * the revision is the adapter's to name when the request gives none, so then it is not known and the
 * check after the adapter ran is the only one. When it is known, the stored attempt of that identity
 * says what it was made from (basis, evaluator, settings, label, verified artifacts) and what it
 * produced; the same request would reproduce it exactly, a different one cannot be stored.
 */
function requireIdentityNotTakenBeforeDispatch(
  store: Store,
  evidence: Evidence,
  request: RescoreRequest,
  artifacts: readonly RecordId<"artifact">[],
): void {
  const revision = request.evaluator.revision;
  if (revision === undefined) return;
  const basis = evidence.basis.record;
  const identity = identityKey({
    ...basis,
    evaluator: { ...basis.evaluator, id: request.evaluator.id, revision },
    label: request.label,
  });
  const stored = store.get(identity);
  if (stored === undefined || stored.record.kind !== "assessment") return;
  for (const version of stored.versions) {
    const held = store.getVersion(version.id as RecordId<"assessment">);
    if (held === undefined || held.record.kind !== "assessment") continue;
    const attempt =
      held.record.source === undefined ? undefined : store.getVersion(held.record.source)?.record;
    // A version that no rescore or recording made (an imported assessment, say) cannot be reproduced
    // by the adapter, so the identity is taken as surely as if a different rescore held it.
    if (attempt === undefined || attempt.kind !== "source" || attempt.attempt?.operation === undefined) {
      throw new AssessmentIdentityTakenError([identity], false);
    }
    const produced = [version.id, ...held.record.members.map((m) => m.evaluation as string)].sort();
    const same =
      digestJson({
        operation: "assess",
        basis: request.assessment,
        evaluator: request.evaluator,
        settings: request.settings ?? {},
        label: request.label,
        artifacts: [...artifacts].sort(),
        produced,
      }) === attempt.contentDigest;
    if (!same) throw new AssessmentIdentityTakenError([identity], false);
  }
}

/** Refuses an assessment or evaluation whose identity holds a stored record with different content. */
function requireFree(
  store: Store,
  records: readonly (AssessmentRecord | EvaluationRecord)[],
  usage: OperationUsage | undefined,
): void {
  const taken: string[] = [];
  for (const record of records) {
    const identity = identityKey(record);
    const stored = store.get(identity);
    if (stored !== undefined && !stored.versions.some((v) => v.id === recordId(record))) taken.push(identity);
  }
  if (taken.length > 0) throw new AssessmentIdentityTakenError(taken, true, usage);
}

/**
 * The usage an adapter reported, only when it is one: a usage that fails the attempt record's own
 * rules is a claim, not a fact, and is reported as the problem it is instead of being echoed.
 */
function reportedUsage(output: AssessOutput): OperationUsage | undefined {
  const usage: unknown = output?.usage;
  return usage !== undefined && operationUsageProblems(usage).length === 0
    ? (usage as OperationUsage)
    : undefined;
}

function commit(
  store: Store,
  prepared: Prepared,
  adapterName: string,
  output: AssessOutput,
): AssessmentOutcome {
  const usage = reportedUsage(output);
  const parsed = parseAssessOutput(prepared.request, prepared.declaration, output);
  if (!parsed.ok) throw new InvalidAssessOutputError(adapterName, parsed.problems, usage);
  requireFree(store, [parsed.assessment, ...parsed.evaluations], usage);

  const source = attemptRecord(prepared.attempt, parsed.assessment, parsed.evaluations, output.usage);
  const link = recordId(source);
  const evaluations = parsed.evaluations.map((e): EvaluationRecord => ({ ...e, source: link }));
  const assessment: AssessmentRecord = { ...parsed.assessment, source: link };
  let report: ReturnType<Store["importRecords"]>;
  try {
    report = store.importRecords([source, ...evaluations, assessment]);
  } catch (error) {
    throw new AssessmentNotStoredError(adapterName, error, usage);
  }
  return {
    assessment: recordId(assessment),
    basis: prepared.attempt.basis,
    attempt: link,
    operation: source.attempt.operation as ReassessmentAttempt,
    evaluations: evaluations.length,
    report,
  };
}

/**
 * Reassesses saved outputs with the project's scorer, through the adapter, and records the result as
 * a NEW assessment beside the original, with its own scorer identity (commit and dirty state),
 * expectations, settings, and the artifacts it was made from. The original assessment and its
 * evaluations are never touched, and nothing is written to the project's files. Repeating the same
 * rescore stores nothing.
 *
 * Refuses, by throwing, and stores nothing: a malformed request (`InvalidAssessmentRequestError`, said
 * first on every path), the adapter offers no `assess` (`AssessNotOfferedError`, said only after the
 * assessment is found and access and the protocol allow a rescore, so a restricted project, an unknown
 * assessment, or a protocol that forbids it is reported as that instead), no such assessment
 * (`BasisNotFoundError`), evidence that cannot be reassessed (`EvidenceNotUsableError`), the dispatch gate
 * with every reason that applies (`DispatchRefusedError`: restriction, protocol, hosted destination without
 * opt-in, spending without authorization or without a supported spend control), outputs that are missing
 * or changed (`ArtifactsNotVerifiedError`), records that are not a new assessment of what was handed
 * (`InvalidAssessOutputError`), or an identity already held by a different result or by an assessment no
 * rescore made (`AssessmentIdentityTakenError`, found before the adapter runs when the request names the
 * evaluator's revision and otherwise after; `afterRun` says which). An adapter's own refusal
 * (`AssessRefusedError`) propagates. Whatever is thrown after the adapter returned
 * (`InvalidAssessOutputError`, `AssessmentIdentityTakenError`, `AssessmentNotStoredError`) carries the
 * `usage` it reported: that was incurred though nothing was stored.
 */
export async function rescore(
  store: Store,
  adapter: Adapter,
  request: RescoreRequest,
): Promise<AssessmentOutcome> {
  defineAdapter(adapter);
  const declaration = adapter.capabilities.operations.assess;
  if (declaration === undefined || adapter.assess === undefined) {
    // The request is judged for form first, as on every path. The evidence's protocol is the stronger
    // fact: a locked evaluation is refused as locked, with its stated reasons, even by an adapter that
    // could not have rescored it anyway. Only when access and the protocol allow (and the assessment is
    // stored) is the missing `assess` what is reported.
    requireWellFormed(attemptInputOf(store, "assess", adapter, NOT_SPENDING, request), request);
    permit(store, "rescore", NOT_SPENDING, request);
    throw new AssessNotOfferedError(adapter.name);
  }
  const prepared = await prepare(store, "assess", adapter, declaration, request);
  const output = await adapter.assess(prepared.request);
  return commit(store, prepared, adapter.name, output);
}

/**
 * Records an assessment that was computed elsewhere (by a person's tooling, say) as a new assessment
 * of saved evidence. It dispatches nothing and cannot spend, but the same permission check, the same
 * verification of the outputs, and the same checks on the records apply as for `rescore`, and it
 * leaves the same attempt record. `producer` names who made the records.
 */
export async function recordAssessment(
  store: Store,
  producer: Pick<Adapter, "name" | "version" | "system">,
  request: RecordAssessmentRequest,
): Promise<AssessmentOutcome> {
  for (const record of request.records) {
    const result = validateRecord(record);
    if (!result.ok) {
      throw new InvalidAssessmentRequestError(
        result.issues.slice(0, 3).map((i) => `record ${i.path || "(record)"}: ${i.message}`),
      );
    }
  }
  const prepared = await prepare(store, "record", producer, NOT_SPENDING, request);
  return commit(store, prepared, producer.name, { records: request.records as readonly AnyRecord[] });
}
