import type { ImportOutput, ImportRequest } from "@assay/adapter-contract";
import {
  SCHEMA_VERSIONS,
  additionArtifactName,
  additionSourceId,
  executionSourceId,
  identityKey,
  known,
  missing,
  recordId,
} from "@assay/records";
import type {
  AnyRecord,
  ArtifactRecord,
  AssessmentRecord,
  EvaluationRecord,
  Evaluator,
  Json,
  Metric,
  ObservationRecord,
  RecordId,
  RunRecord,
  SourceRecord,
  Warning,
} from "@assay/records";
import type { ResultsDeclaration, ResultsProtocol } from "./declaration";
import type { ResultsAssessment, ResultsCase } from "./format";
import { readResults } from "./read";
import type { ResearchResults, ResultsFile } from "./read";

// Maps checked results onto Assay records: one source, one run and its arms, the files it refers to,
// then observations, evaluations and assessments. The case id is the scenario id and every assessment
// names one arm, so `compare` pairs cases across arms. Observations carry no calls and no
// `derivedFrom`: an answer composed from saved model readings neither made a call of its own nor
// reuses one observation.
//
// An addition maps to the same run, arms and observations as the execution it adds to. Only its source
// and its own files take other names, so it is new evidence and not a changed copy of the first results.

const NO_CASES = "the results hold totals only; no per-case results were imported";

function runWarnings(results: ResearchResults): Warning[] {
  const warnings: Warning[] = [];
  if (results.manifest.assembled === "after_execution") {
    warnings.push({
      code: "assembled_after_execution",
      message:
        "These results were assembled after the run, so what they state about it was not all captured while it ran.",
    });
  }
  if (results.cases === undefined) {
    warnings.push({
      code: "per_case_data_unavailable",
      message: `${NO_CASES.charAt(0).toUpperCase()}${NO_CASES.slice(1)}.`,
    });
  }
  warnings.push({
    code: "no_calls_recorded",
    message:
      "These results record no calls. Zero calls and zero billed cost shown for this run are not a measurement: whatever calls and costs lie behind the results are not recorded here.",
  });
  return [...warnings, ...(results.manifest.warnings ?? []).map(({ code, message }) => ({ code, message }))];
}

function metricsOf(entry: ResultsAssessment, protocol: ResultsProtocol): Metric[] {
  const stated: Metric[] = [];
  const denominators = new Map<string, number>();
  for (const metric of entry.metrics) {
    const declared = protocol.metrics.find((m) => m.name === metric.name);
    if (declared === undefined) throw new Error("metricsOf needs results that were read by readResults");
    stated.push({
      name: declared.name,
      unit: declared.unit,
      direction: declared.direction,
      aggregation: declared.aggregation,
      value: { ...metric.value },
    });
    if (declared.denominator !== undefined && metric.denominator !== undefined) {
      denominators.set(declared.denominator, metric.denominator);
    }
  }
  for (const [name, value] of denominators) {
    stated.push({
      name,
      unit: known("count"),
      direction: "not_directional",
      aggregation: "count",
      value: { state: "computed", value },
    });
  }
  return stated;
}

function evaluatorOf(entry: ResultsAssessment): Evaluator {
  const { id, revision, kind, model, prompt } = entry.evaluator;
  return {
    id,
    revision,
    kind,
    scorerCommit: entry.implementation,
    ...(model === undefined ? {} : { model }),
    ...(prompt === undefined ? {} : { prompt }),
  };
}

/**
 * The records of results that `readResults` returned, in dependency order. Pure: the same results,
 * project and time give the same records.
 */
export function resultsRecords(
  results: ResearchResults,
  request: Pick<ImportRequest, "project" | "importedAt">,
  declaration: ResultsDeclaration,
): AnyRecord[] {
  const { manifest, protocol } = results;
  const { project } = request;
  const { suite } = protocol;
  const { name: adapterName, version, system } = declaration.adapter;
  const runId = manifest.executionId;
  const { addition } = manifest;
  const runKey = { scheme: "native", runId } as const;

  const source: SourceRecord = {
    kind: "source",
    schemaVersion: SCHEMA_VERSIONS.source,
    project,
    system,
    sourceId: addition === undefined ? executionSourceId(runId) : additionSourceId(runId, addition),
    // The manifest lists every other file by digest, and each was verified against it.
    contentDigest: results.manifestFile.digest,
    locator: results.directory,
    attempt: { importedAt: request.importedAt, adapter: { name: adapterName, version } },
  };
  const sourceId = recordId(source);
  const base = { project, suite, source: sourceId } as const;

  const run: RunRecord = {
    kind: "run",
    schemaVersion: SCHEMA_VERSIONS.run,
    ...base,
    key: runKey,
    ...(manifest.question.state === "known" ? { question: manifest.question.value } : {}),
    startedAt: manifest.startedAt,
    completion: manifest.completion,
    configuration: known({
      formatVersion: manifest.formatVersion,
      protocol: { ...manifest.protocol },
      assembled: manifest.assembled,
      configuration: { ...manifest.configuration } as Json,
    }),
    arms: manifest.arms.map((arm) => ({
      armId: arm.armId,
      ...(arm.label === undefined ? {} : { label: arm.label }),
      configuration: arm.configuration,
    })),
    sourceState: {
      commit: manifest.sourceState.commit,
      dirty: manifest.sourceState.dirty,
      changedPaths:
        manifest.sourceState.changedPaths.state === "known"
          ? known([...manifest.sourceState.changedPaths.value])
          : manifest.sourceState.changedPaths,
    },
    dataset: manifest.dataset,
    scenarioDigestCovers:
      results.cases === undefined
        ? missing(NO_CASES)
        : protocol.scenarioDigestCovers.state === "known"
          ? known([...protocol.scenarioDigestCovers.value])
          : protocol.scenarioDigestCovers,
    warnings: runWarnings(results),
  };

  // A file a case names as evidence is that trial's output. It keeps its path as its name in an
  // addition too, so the observation that lists it stays the same.
  const outputs = new Set((results.cases ?? []).flatMap((row) => row.evidence ?? []));
  const nameOf = (path: string): string =>
    addition === undefined || outputs.has(path) ? path : additionArtifactName(addition, path);
  const artifact = (file: ResultsFile): ArtifactRecord => ({
    kind: "artifact",
    schemaVersion: SCHEMA_VERSIONS.artifact,
    project,
    scope: runId,
    name: nameOf(file.path),
    contentDigest: file.digest,
    size: file.size,
    custody: "referenced",
    locator: file.path,
    source: sourceId,
  });
  const files = [
    artifact(results.manifestFile),
    ...(manifest.cases === undefined ? [] : [artifact(manifest.cases)]),
  ];
  const evidence = new Map<string, { role: string; artifact: RecordId<"artifact"> }>();
  for (const listed of manifest.artifacts) {
    const record = artifact(listed);
    files.push(record);
    evidence.set(listed.path, { role: listed.role, artifact: recordId(record) });
  }

  const observationOf = (row: ResultsCase): ObservationRecord => ({
    kind: "observation",
    schemaVersion: SCHEMA_VERSIONS.observation,
    ...base,
    key: { ...runKey, armId: row.armId, scenarioId: row.caseId, repetition: 0 },
    scenarioDigest: row.scenarioDigest,
    outcome: row.outcome,
    ...(row.errorCode === undefined ? {} : { error: row.errorCode }),
    calls: [],
    outputs: (row.evidence ?? []).map((path) => {
      const found = evidence.get(path);
      if (found === undefined) throw new Error("resultsRecords needs results that were read by readResults");
      return { ...found };
    }),
  });
  const observed = (results.cases ?? []).map((row) => ({ row, observation: observationOf(row) }));

  const evaluations: EvaluationRecord[] = [];
  const assessments = manifest.assessments.map((entry): AssessmentRecord => {
    const evaluator = evaluatorOf(entry);
    const members: AssessmentRecord["members"] = [];
    for (const { row, observation } of observed) {
      if (row.armId !== entry.armId) continue;
      const verdict = row.verdicts.find((v) => v.scoring === entry.scoring);
      if (verdict === undefined) continue;
      const trial = identityKey(observation);
      const evaluation: EvaluationRecord = {
        kind: "evaluation",
        schemaVersion: SCHEMA_VERSIONS.evaluation,
        ...base,
        trial,
        observation: recordId(observation),
        // Tells the scoring rules of one trial apart even under one evaluator revision.
        sourceEvaluationId: entry.scoring,
        evaluator,
        expectations: verdict.expectationDigest,
        results: verdict.criteria.map(({ criterion, state }) => ({ criterion, state })),
        metrics: [],
      };
      evaluations.push(evaluation);
      members.push({ trial, evaluation: recordId(evaluation), basis: "original" });
    }
    members.sort((a, b) => (a.trial < b.trial ? -1 : 1));
    const { context, protocol: stated } = entry.settings;
    return {
      kind: "assessment",
      schemaVersion: SCHEMA_VERSIONS.assessment,
      ...base,
      run: runKey,
      armId: entry.armId,
      label: entry.scoring,
      evaluator,
      expectationVersion: entry.expectationVersion,
      settings: {
        ...(context === undefined ? {} : { context: { ...context } }),
        ...(stated === undefined ? {} : { protocol: { ...stated } }),
      },
      // A denominator is not a trial: totals alone say nothing about how many trials there were.
      expectedTrials:
        results.cases === undefined || entry.expectedCases === undefined
          ? missing(NO_CASES)
          : known(entry.expectedCases),
      members,
      metrics: metricsOf(entry, protocol),
    };
  });

  return [source, run, ...files, ...observed.map((o) => o.observation), ...evaluations, ...assessments];
}

/** `readResults` then `resultsRecords`: what an adapter's `import` returns for a research-results source. */
export async function importResults(
  request: ImportRequest,
  declaration: ResultsDeclaration,
): Promise<ImportOutput> {
  const results = await readResults(request.location, declaration);
  return {
    sourceVersion: results.manifest.formatVersion,
    records: resultsRecords(results, request, declaration),
  };
}
