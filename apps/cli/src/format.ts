import type { Json, Known, MembershipSummary, OperationUsage, RunAttempt, Warning } from "@assay/records";
import type {
  ArmReport,
  ArtifactEntry,
  AssessmentEvidenceReport,
  AssessmentListing,
  AssessmentReport,
  CallTotals,
  ConflictReport,
  EvidenceFile,
  FileReport,
  ImportSummary,
  LinkedArtifactEntry,
  ObservationReport,
  OutcomeCounts,
  ProjectListing,
  RunListing,
  RunReport,
  SharedArtifactEntry,
} from "@assay/inspect";
import { describeKey, describeSourceId } from "@assay/inspect";
import type { RunStatus } from "@assay/store";

// Plain text for people. Every function here turns a report into lines; none of them decides
// anything. Absent facts are always written out as "missing (reason)" and never left blank.

export const lines = (...parts: (string | readonly string[] | undefined)[]): string =>
  `${parts.flatMap((p) => (p === undefined ? [] : typeof p === "string" ? [p] : [...p])).join("\n")}\n`;

export const indent = (text: string, by = 2): string => `${" ".repeat(by)}${text}`;

/** The first 12 hex digits of a record id: enough to read, and `show` accepts any unique prefix. */
export const shortId = (id: string): string => {
  const marker = ":sha256:";
  const at = id.indexOf(marker);
  return at < 0
    ? id
    : `${id.slice(0, at + marker.length)}${id.slice(at + marker.length, at + marker.length + 12)}`;
};

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export function inline(value: unknown, max = 120): string {
  const text = JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A known value through `show`, or `missing (reason)`. */
export function know<T>(value: Known<T>, show: (v: T) => string): string {
  return value.state === "known" ? show(value.value) : `missing (${value.reason})`;
}

export const number = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(4));

const usd = (n: number): string => `$${n.toFixed(4)}`;

function statusText(status: RunStatus, completion?: Known<string> | null): string {
  if (status.phase === "final") {
    return completion?.state === "missing" ? `unknown -- missing (${completion.reason})` : status.completion;
  }
  const progress =
    status.completed !== undefined && status.total !== undefined
      ? ` ${status.completed}/${status.total}`
      : "";
  return `in progress (${status.state}${progress}); no completed record yet`;
}

export function callsText(c: CallTotals, recorded: boolean): string {
  if (!recorded)
    return "calls and cost: missing (this source records no calls, so they are unknown, not zero)";
  const parts = [
    `calls ${c.calls} (live ${c.byOrigin.live}, mock ${c.byOrigin.mock}, replay ${c.byOrigin.replay})`,
    `billed ${usd(c.billedUsd)} over ${plural(c.billedCalls, "call")}`,
    `not billed ${c.notBilledCalls}`,
    `unknown cost ${c.unknownCostCalls}`,
    `outcome never recorded ${c.byStatus.unknown}`,
  ];
  return parts.join("; ");
}

export const outcomesText = (o: OutcomeCounts): string =>
  `${plural(o.trials, "trial")}: completed ${o.completed}, failed ${o.failed}, skipped ${o.skipped}, interrupted ${o.interrupted}`;

/** What an adapter reported it used: calls, tokens, and cost (an unknown cost is said to be unknown). */
export function describeUsage(u: OperationUsage): string {
  const tokens =
    u.inputTokens === undefined && u.outputTokens === undefined
      ? "tokens not reported"
      : `tokens in ${u.inputTokens ?? "not reported"}, out ${u.outputTokens ?? "not reported"}`;
  const cost =
    u.cost.basis === "billed"
      ? `cost ${usd(u.cost.usd)} billed`
      : u.cost.basis === "not_billed"
        ? "cost: not billed"
        : `cost unknown (${u.cost.reason})`;
  return `${plural(u.calls, "call")}; ${tokens}; ${cost}`;
}

/** What a stored attempt says about a delegated run: the mode, how it ended, the grounds, and any usage. */
export function delegationLines(operation: RunAttempt): string[] {
  const spend =
    operation.spend.state === "not_required"
      ? "not required (a run in this mode cannot spend)"
      : `authorized${operation.spend.capUsd === undefined ? ", no cap given" : `, cap ${usd(operation.spend.capUsd)}`}`;
  const destination =
    operation.destination.kind === "local"
      ? "local: nothing left this machine"
      : `hosted ${JSON.stringify(operation.destination.name)} (opted in)`;
  return [
    `delegated  ${operation.mode} run through the adapter; the runner reports it ${operation.outcome}`,
    `           spend ${spend}; destination ${destination}`,
    `           usage ${operation.usage === undefined ? "none reported (this adapter does not spend)" : describeUsage(operation.usage)}`,
    ...(operation.replayFrom === undefined
      ? []
      : [`           replayed from ${operation.replayFrom.join("; ")}`]),
  ];
}

function warningLines(warnings: readonly Warning[], prefix = "WARNING"): string[] {
  return warnings.flatMap((w) => [
    `${prefix} ${w.code}: ${w.message}`,
    ...(w.details === undefined ? [] : [indent(`details: ${inline(w.details, 400)}`, 4)]),
  ]);
}

function membershipText(m: MembershipSummary): string {
  const unassessed = m.unassessed === undefined ? "unknown" : String(m.unassessed);
  return `members ${m.total}: original ${m.original}, amended ${m.amended}, carried forward ${m.carriedForward}; unassessed ${unassessed}`;
}

function evaluatorText(e: AssessmentReport["evaluator"]): string {
  const scorer = know(e.scorerCommit, (c) => c);
  return `${e.id} revision ${e.revision} (${e.kind}); scorer commit ${scorer}`;
}

// ---------------------------------------------------------------------------------------------

export function formatImport(
  summary: ImportSummary,
  info: { project: string; system: string; sourceVersion: string; location: string; store: string },
): string {
  const head = `imported ${info.system} source (version ${info.sourceVersion}) from ${info.location} into project ${info.project}`;
  const counts = `stored ${summary.stored}, unchanged ${summary.unchanged}, conflicts ${summary.conflicts} (of ${plural(summary.total, "record")})`;
  const kinds = summary.byKind.map(
    (k) => `  ${k.kind.padEnd(11)} stored ${k.stored}, unchanged ${k.unchanged}, conflicts ${k.conflicts}`,
  );
  return lines(
    head,
    `store ${info.store}`,
    counts,
    summary.noop
      ? "nothing new: everything in this source was already stored, so no execution, repetition, or cost was added"
      : summary.locationOnly
        ? "already stored; new location recorded: no execution, repetition, or cost was added"
        : undefined,
    kinds,
    summary.conflicts === 0
      ? undefined
      : [
          "",
          `CONFLICTS (${summary.conflicts}): the source differs from evidence already stored under the same identity.`,
          "Both versions are kept; the first-stored version is the default. Nothing was overwritten, and a conflicting",
          "version is not counted as another execution, repetition, or cost.",
          ...summary.conflictList.flatMap((c) => [
            indent(`${c.label}`),
            indent(
              `new version ${shortId(c.id)}; earlier ${c.conflictsWith.map(shortId).join(", ") || "(none)"}`,
              4,
            ),
          ]),
          "Run `assay show <run>` to see both versions.",
        ],
  );
}

// ---------------------------------------------------------------------------------------------

/** `mark` says why the starred version is starred: a run reads a default, other views show an exact one. */
function conflictLines(conflicts: readonly ConflictReport[], mark = "shown by default"): string[] {
  return conflicts.flatMap((c) => [
    indent(
      `${c.label}: ${plural(c.versions.length, "stored version")}; differs in ${c.differs.join(", ") || "(nothing in the evidence content)"}`,
    ),
    ...c.versions.map((v) =>
      indent(
        `${v.selected ? "*" : "-"} ${shortId(v.id)} stored ${v.storedAt}${v.selected ? ` (${mark})` : ""}${
          c.differs.length === 0
            ? ""
            : `  ${c.differs.map((f) => `${f}=${inline(v.fields[f], 80)}`).join("  ")}`
        }`,
        4,
      ),
    ),
  ]);
}

function assessmentLines(a: AssessmentReport, options: { members: boolean }): string[] {
  return [
    indent(
      `${a.label}${a.armId === null ? "" : ` · arm ${a.armId}`} · ${shortId(a.id)}${a.conflict ? " · CONFLICT: more than one stored version" : ""}`,
    ),
    indent(
      `evaluator ${evaluatorText(a.evaluator)}; expectations ${know(a.expectationVersion, (v) => v)}`,
      4,
    ),
    indent(membershipText(a.membership), 4),
    indent(
      a.supersedes === null
        ? "supersedes: nothing (an original population)"
        : `supersedes: ${a.supersedes.label ?? "(unlabelled)"} ${shortId(a.supersedes.id)}`,
      4,
    ),
    ...(a.metrics.length === 0
      ? []
      : [
          indent(
            `metrics: ${a.metrics
              .map(
                (m) =>
                  `${m.name}=${m.value.state === "computed" ? number(m.value.value) : `uncomputable (${m.value.reason})`}`,
              )
              .join(", ")}`,
            4,
          ),
        ]),
    ...(options.members
      ? a.members.map((m) => indent(`${m.basis.padEnd(15)} ${m.trial}  ${shortId(m.evaluation)}`, 6))
      : []),
  ];
}

/** Which trial a file belongs to, with the id `show` takes for it. */
function trialText(file: ArtifactEntry): string {
  const arm = file.armId === null ? "" : `arm ${file.armId}, `;
  const repetition = file.repetition === null ? "" : `, repetition ${file.repetition}`;
  return `  [${arm}case ${file.caseId}${repetition}; ${shortId(file.observationId)}]`;
}

/**
 * One group of files: its status counts, then the files that need attention, or every file with
 * `all`. The title says what the files are evidence of, so no group is read as another.
 */
function fileLines<E extends EvidenceFile>(
  title: string,
  report: FileReport<E>,
  all: boolean,
  suffix: (file: E) => string = () => "",
): string[] {
  const counts = Object.entries(report.counts)
    .filter(([, n]) => n > 0)
    .map(([state, n]) => `${state} ${n}`)
    .join(", ");
  const shown = report.entries.filter((file) => all || file.attention);
  return [
    `${title} (${report.total}${report.verified ? ", verified now against the files they point at" : ", not verified"}): ${counts || "none"}`,
    ...shown.map((a) =>
      indent(
        `${a.availability.padEnd(12)} ${a.name} (${a.locator}, ${a.size} bytes) ${shortId(a.id)}${a.reason === null ? "" : ` -- ${a.reason}`}${suffix(a)}`,
      ),
    ),
    ...(shown.length === report.total
      ? []
      : [
          indent(
            `(${shown.length === 0 ? "none needs attention" : "the rest are available"}; use --artifacts to list every one)`,
          ),
        ]),
  ];
}

const trialFileLines = (report: FileReport<ArtifactEntry>, all: boolean): string[] =>
  fileLines("TRIAL ARTIFACTS", report, all, trialText);

/** The run's own files, left out when it has none. An addition's file is named by its path. */
function sharedFileLines(report: FileReport<SharedArtifactEntry>, all: boolean): string[] {
  const entries = report.entries.map((file) =>
    file.addition === undefined ? file : { ...file, name: file.locator },
  );
  return report.total === 0
    ? []
    : [
        "",
        ...fileLines("SHARED RUN ARTIFACTS", { ...report, entries }, all, (file) =>
          file.addition === undefined ? "" : `  [addition ${file.addition}]`,
        ),
        indent("shared by the whole run: not the evidence of any one arm, trial or score"),
      ];
}

function linkedFileLines(report: FileReport<LinkedArtifactEntry>, all: boolean): string[] {
  return report.total === 0
    ? []
    : [
        "",
        ...fileLines("ASSESSMENT-LINKED ARTIFACTS", report, all),
        indent("read by the operation that made this assessment"),
      ];
}

function armLines(arm: ArmReport, callsRecorded: boolean): string[] {
  return [
    indent(
      `${arm.armId}${arm.label === null ? "" : ` "${arm.label}"`}${arm.selected ? "" : " (not selected)"}; origin ${callsRecorded ? arm.origin : "missing"}`,
    ),
    indent(outcomesText(arm.outcomes), 4),
    indent(callsText(arm.calls, callsRecorded), 4),
    indent(`configuration: ${know(arm.configuration, (c: Json) => inline(c, 300))}`, 4),
  ];
}

export function formatRun(
  report: RunReport,
  options: { artifacts: boolean; members: boolean; trials: boolean },
): string {
  const key = report.key;
  const sourceState = report.sourceState;
  const state =
    sourceState === null
      ? "missing (the run has no completed record yet)"
      : [
          `commit ${know(sourceState.commit, (c) => c)}`,
          `working tree ${know(sourceState.dirty, (d) => (d ? "dirty" : "clean"))}`,
          `changed paths ${know(sourceState.changedPaths, (p) => (p.length === 0 ? "none" : p.join(", ")))}`,
        ].join("; ");
  return lines(
    `run ${key.runId}   (${key.scheme}, suite ${report.suite})${report.selection.armId === null ? "" : `   -- arm ${report.selection.armId} only`}`,
    indent(`record      ${report.id === null ? "none yet" : shortId(report.id)}`),
    indent(`project     ${report.project}`),
    indent(`status      ${statusText(report.status, report.completion)}`),
    indent(`question    ${report.question ?? "missing (the source states none)"}`),
    indent(`started     ${report.startedAt === null ? "missing" : know(report.startedAt, (t) => t)}`),
    indent(`origin      ${report.callsRecorded ? report.origin : "missing (this source records no calls)"}`),
    indent(`source      ${state}`),
    indent(
      `dataset     ${report.dataset === null ? "missing" : know(report.dataset, (d) => (d.digest === undefined ? d.id : `${d.id} (${d.digest})`))}`,
    ),
    indent(
      `digests     scenario digests cover ${
        report.scenarioDigestCovers === null
          ? "missing"
          : know(report.scenarioDigestCovers, (c) => c.join(", "))
      }`,
    ),
    indent(
      `config      ${report.configuration === null ? "missing" : know(report.configuration, (c) => inline(c, 300))}`,
    ),
    indent(
      `imported    ${report.locations.length === 0 ? "from no known location" : `from ${report.locations.join("; ")}`}`,
    ),
    report.source === null
      ? undefined
      : indent(
          `            by adapter ${report.source.adapter.name} ${report.source.adapter.version} at ${report.source.importedAt} (${report.source.system} ${describeSourceId(report.source.sourceId)})`,
        ),
    report.source?.operation?.name === "run"
      ? delegationLines(report.source.operation).map((l) => indent(l))
      : undefined,
    "",
    report.warnings.length === 0 ? "warnings: none" : warningLines(report.warnings),
    "",
    `ARMS (${report.arms.length})`,
    report.arms.length === 0
      ? indent("none: this run has no arms (a legacy shape names cases, not arms)")
      : report.arms.flatMap((arm) => armLines(arm, report.callsRecorded)),
    "",
    `SELECTED  ${outcomesText(report.outcomes)}`,
    indent(callsText(report.calls, report.callsRecorded)),
    report.lineage.derived === 0
      ? undefined
      : indent(
          `lineage: ${plural(report.lineage.derived, "trial")} replay or reuse a saved result (each is linked to its original, so none is an independent repetition and none adds spend); ${report.lineage.independent} independent`,
        ),
    options.trials || report.trials.length === 0
      ? undefined
      : indent("(--trials lists each trial with the id `assay show` takes to show its evidence)"),
    options.trials
      ? [
          "",
          `TRIALS (${report.trials.length}): \`assay show <observation id>\` shows one trial's evidence`,
          ...report.trials.map((t) =>
            indent(
              `${describeKey(t.key)}${t.conflict ? " [CONFLICT]" : ""}: ${t.outcome}; origin ${report.callsRecorded ? t.origin : "missing"}; ${
                report.callsRecorded
                  ? `${plural(t.calls, "call")}, ${
                      t.origin === "mock" || t.origin === "replay"
                        ? "not billed"
                        : `billed ${usd(t.billedUsd)}`
                    }${t.unknownCostCalls === 0 ? "" : `, unknown cost ${t.unknownCostCalls}`}`
                  : "calls missing"
              }; ${plural(t.outputs, "output")}${
                t.deletedOutputs === 0 ? "" : ` (${t.deletedOutputs} deleted)`
              }${
                t.derivedFrom === null
                  ? ""
                  : `; derived from ${t.derivedFrom.key === null ? shortId(t.derivedFrom.id) : describeKey(t.derivedFrom.key)} (${shortId(t.derivedFrom.id)})`
              }; ${shortId(t.id)}`,
            ),
          ),
        ]
      : undefined,
    "",
    `FAILURES (${report.failures.length}): trials that did not complete`,
    report.failures.length === 0
      ? indent("none")
      : report.failures.map((f) =>
          indent(
            `${describeKey(f.key)}: ${f.outcome}${f.error === null ? "" : ` -- ${f.error}`}${
              f.callsWithoutOutcome === 0
                ? ""
                : ` -- ${plural(f.callsWithoutOutcome, "call")} dispatched with no recorded outcome`
            }`,
          ),
        ),
    "",
    trialFileLines(report.artifacts, options.artifacts),
    sharedFileLines(report.sharedArtifacts, options.artifacts),
    "",
    `ASSESSMENTS (${report.assessments.length})`,
    report.assessments.length === 0
      ? indent("none")
      : report.assessments.flatMap((a) => assessmentLines(a, options)),
    report.assessments.length === 0
      ? undefined
      : indent("(`assay show <assessment id>` shows the evidence behind one)"),
    "",
    report.conflicts.length === 0
      ? "CONFLICTS: none"
      : [
          `CONFLICTS (${report.conflicts.length}): the same identity was stored with different content. Both versions are kept.`,
          ...conflictLines(report.conflicts),
        ],
  );
}

export function formatAssessment(
  detail: AssessmentEvidenceReport,
  options: { artifacts: boolean; members: boolean },
): string {
  const a = detail.assessment;
  return lines(
    `assessment ${a.label} ${shortId(a.id)}   (run ${a.run.runId}, ${a.run.scheme}, suite ${a.suite})`,
    "",
    detail.run === null
      ? "run record not stored, so its warnings are unknown"
      : detail.warnings.length === 0
        ? `warnings from run ${a.run.runId}: none`
        : warningLines(detail.warnings),
    "",
    assessmentLines(a, options),
    "",
    trialFileLines(detail.artifacts, options.artifacts),
    indent("outputs of the exact trial versions this assessment's members judged"),
    sharedFileLines(detail.sharedArtifacts, options.artifacts),
    linkedFileLines(detail.linkedArtifacts, options.artifacts),
    "",
    detail.conflicts.length === 0
      ? "CONFLICTS: none"
      : ["CONFLICTS", ...conflictLines(detail.conflicts, "shown here")],
  );
}

export function formatObservation(report: ObservationReport, options: { artifacts: boolean }): string {
  const key = report.key;
  return lines(
    `observation ${shortId(report.id)}   (run ${key.runId}, ${key.scheme}, suite ${report.suite})`,
    indent(`project     ${report.project}`),
    indent(
      `run         ${report.run === null ? "run record not stored" : `${shortId(report.run.id)} (\`assay show\` with this id shows the whole run)`}`,
    ),
    indent(`arm         ${report.armId ?? "missing (a legacy source names no arms)"}`),
    indent(`case        ${report.caseId}`),
    indent(`repetition  ${report.repetition ?? "missing (a legacy source numbers no repetitions)"}`),
    indent(`outcome     ${report.outcome}`),
    report.error === null ? undefined : indent(`error       ${report.error}`),
    report.conflict
      ? indent(
          `versions    CONFLICT: ${plural(report.versions, "stored version")} of this trial; this is the one named`,
        )
      : undefined,
    "",
    report.run === null
      ? "run record not stored, so its warnings are unknown"
      : report.warnings.length === 0
        ? "warnings: none"
        : warningLines(report.warnings),
    "",
    // The header names the trial, so its files do not repeat it.
    fileLines("TRIAL ARTIFACTS", report.artifacts, options.artifacts),
    indent("outputs of this trial version only"),
    "",
    report.conflicts.length === 0
      ? "CONFLICTS: none"
      : ["CONFLICTS", ...conflictLines(report.conflicts, "shown here")],
  );
}

// ---------------------------------------------------------------------------------------------

function runListingLines(run: RunListing): string[] {
  return [
    `${run.key.runId}   (${run.key.scheme}, suite ${run.suite}) ${run.id === null ? "no record yet" : shortId(run.id)}`,
    indent(
      `${statusText(run.status, run.completion)}; origin ${run.callsRecorded ? run.origin : "missing"}; started ${run.startedAt === null ? "missing" : know(run.startedAt, (t) => t)}`,
    ),
    indent(
      run.arms.length === 0
        ? "arms: none"
        : `arms: ${run.arms.map((a) => `${a.armId} (${plural(a.trials, "trial")}, ${run.callsRecorded ? a.origin : "origin missing"})`).join(", ")}`,
    ),
    indent(outcomesText(run.outcomes)),
    indent(callsText(run.calls, run.callsRecorded)),
    indent(
      `assessments ${run.assessments}; ${run.conflicts === 0 ? "no conflicts" : `CONFLICTS ${run.conflicts}`}`,
    ),
    ...warningLines(run.warnings).map((l) => indent(l)),
  ];
}

function assessmentListingLines(a: AssessmentListing): string[] {
  return [
    `${a.label}${a.armId === null ? "" : ` · arm ${a.armId}`} · run ${a.run.runId} · ${shortId(a.id)}${a.conflict ? " · CONFLICT" : ""}`,
    indent(`evaluator ${evaluatorText(a.evaluator)}`),
    indent(membershipText(a.membership)),
    indent(
      a.supersedes === null
        ? "supersedes: nothing"
        : `supersedes: ${a.supersedes.label ?? "(unlabelled)"} ${shortId(a.supersedes.id)}`,
    ),
    ...warningLines(a.warnings, "WARNING (from its run)").map((l) => indent(l)),
  ];
}

export function formatListing(
  listing: ProjectListing,
  store: { path: string; exists: boolean },
  controls: readonly string[],
): string {
  const c = listing.counts;
  const conflicted = Object.entries(c).filter(([, n]) => n.conflicts > 0);
  return lines(
    `project ${listing.project}   store ${store.path}${store.exists ? "" : " (not created yet: nothing has been imported)"}`,
    ...controls,
    `records (distinct): ${Object.entries(c)
      .map(([kind, n]) => `${kind} ${n.identities}`)
      .join(", ")}`,
    conflicted.length === 0
      ? "conflicts: none"
      : `CONFLICTS: ${conflicted.map(([kind, n]) => `${kind} ${n.conflicts}`).join(", ")} identities have more than one stored version`,
    "",
    `SOURCES (${listing.sources.length})`,
    listing.sources.length === 0
      ? indent("none")
      : listing.sources.flatMap((s) => [
          indent(
            `${s.system} ${describeSourceId(s.sourceId)}   ${shortId(s.id)}${s.conflict ? "   CONFLICT: more than one version" : ""}`,
          ),
          indent(
            `adapter ${s.adapter.name} ${s.adapter.version}; imported ${s.importedAt}; from ${s.locations.join("; ")}`,
            4,
          ),
        ]),
    "",
    `RUNS (${listing.runs.length})`,
    listing.runs.length === 0
      ? indent("none")
      : listing.runs.flatMap((r) => [...runListingLines(r).map((l) => indent(l)), ""]).slice(0, -1),
    "",
    `ASSESSMENTS (${listing.assessments.length})`,
    listing.assessments.length === 0
      ? indent("none")
      : listing.assessments.flatMap((a) => assessmentListingLines(a).map((l) => indent(l))),
  );
}
