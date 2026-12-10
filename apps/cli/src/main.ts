import { parseArgs } from "node:util";
import { checkCommand } from "./check-command";
import {
  compareCommand,
  importCommand,
  listCommand,
  rescoreCommand,
  restrictCommand,
  runCommand,
  showCommand,
  unrestrictCommand,
} from "./commands";
import type { Options } from "./commands";
import { controlsCommand, deleteCommand, destinationCommand, exportCommand } from "./data-commands";
import { CliError, EXIT, errorEnvelope } from "./errors";
import { toCliError } from "./failures";
import type { Io } from "./io";

export type { Io } from "./io";
export { EXIT } from "./errors";

const USAGE = `assay: record and inspect evaluation evidence

usage:
  assay check <directory-or-manifest>  check a research-results.json against the format version and
                                       schema only; takes --json, and needs no project or store
  assay import <source-name-or-path>   read a source through the project's adapter and store it
  assay list                           sources, runs, and assessments in the project
  assay show [<id>]                    the evidence of a run, an assessment or one trial's
                                       observation, its files verified now; with no argument, the
                                       project's data controls (restriction, hosted opt-in, copies)
                                       show <run> [--arm <id>] [--trials] [--members] [--artifacts]
                                       show <assessment> [--members] [--artifacts]
                                       show <observation> [--artifacts]
  assay compare --baseline <assessment> --candidate <assessment>
                                       compare two assessments, with flags and no labels
  assay rescore <assessment> --label <text> --evaluator <id[@revision]>
                                       score the assessment's saved outputs again through the
                                       project's adapter; stored as a new assessment beside it
  assay run <suite> --mode mock|replay|live
                                       delegate a run to the project's own runner through the
                                       adapter and store what it wrote, as an import would
  assay export (--run <key> | --assessment <id> | --observation <id> | --all)... --to <path>
                                       write the selected evidence, with its relationships, as a
                                       bundle in a local file (--hosted <name> is gated, and sends
                                       nothing: no hosted transport exists)
  assay delete <artifact-id>           delete Assay's own captured copy of an artifact's bytes (a
                                       referenced artifact is the project's file and is refused)
  assay destination enable <name>      opt this project in to a hosted destination (off by default)
  assay destination disable <name>     opt out again
  assay restrict --reason <text>       refuse to show or export the project's evidence
  assay unrestrict                     lift the restriction

options:
  --config <path>   project configuration (default: $ASSAY_CONFIG, else assay.config.json in the
                    current directory or the nearest parent)
  --store <path>    store file (default: $ASSAY_STORE, else the private per-user location)
  --json            machine-readable output
  --arm <id>        show: only this arm of a run
  --artifacts       show: list every file in scope, not only the ones that need attention
  --members         show: list the members of a run's assessments, or of the assessment
  --trials          show: list every trial of a run with its identity and observation id
  --baseline <id>   compare: the baseline assessment (a record id or a unique prefix)
  --candidate <id>  compare: the candidate assessment
  --select <id>     compare: read this stored version of a run or an observation instead of the
                    first-stored one (repeatable)
  --cases <n|all>   compare: how many changed cases to list in text (default 20)
  --label <text>    rescore: the new assessment's label (required; part of its identity)
  --evaluator <id>  rescore: the scorer to ask the adapter for, <id> or <id>@<revision> (required);
                    a scoped id is @scope/name, with an optional revision: @scope/name@3
  --settings <json> rescore: scorer settings, a JSON object or @<file> (recorded on the assessment)
  --authorize-spend rescore, run: allow an adapter that declares it can spend to do so (never implied)
  --spend-cap <usd> rescore, run: the cap passed to a spending adapter or runner, and recorded;
                    a live run needs it, and both need --authorize-spend
  --mode <mode>     run: mock or replay (never spend), or live (spends; see below); required
  --replay-from <location>
                    run: an earlier run a replay draws from, a configured source name or a
                    location the adapter reads (repeatable; replay only)
  --run-id <id>     run: the run id wanted, when the runner lets it be chosen
  --output <path>   run: where the runner writes its files (default: the adapter's own location)
  --options <json>  run: adapter options, a JSON object or @<file> (not interpreted by Assay)
  --run <key>       export: a run, by key or record id (repeatable)
  --assessment <id> export: an assessment, by record id or unique prefix (repeatable)
  --observation <id>
                    export: an observation, by record id or unique prefix (repeatable)
  --all             export: every stored run and assessment
  --to <path>       export: the file to write (relative to the working directory); refused inside a
                    git repository or memory directory, or over an existing file
  --hosted <name>   export: a hosted destination; refused unless the project enabled it
  --overwrite       export: replace an existing file at --to
  --allow-inside-repository
                    export: write inside a git repository on purpose
  --reason <text>   restrict, delete, destination enable: why, kept with the mark
  --help            this text

Assay contacts no network service itself and has no hosted transport. Only rescore and run run
anything of the project's: the adapter's scorer, or its runner. Either spends money only with
--authorize-spend (a live run also needs --spend-cap) and an adapter that declares it can, and one
that would send evidence to a hosted service is refused unless the project enabled that destination
(assay destination enable; off by default). A run that was interrupted or failed exits 11 and the
report says what was kept and what is unknown.
`;

const COMMON = ["config", "store", "json", "help"] as const;
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  check: ["json", "help"],
  import: COMMON,
  list: COMMON,
  show: [...COMMON, "arm", "artifacts", "members", "trials"],
  export: [
    ...COMMON,
    "run",
    "assessment",
    "observation",
    "all",
    "to",
    "hosted",
    "overwrite",
    "allow-inside-repository",
  ],
  delete: [...COMMON, "reason"],
  destination: [...COMMON, "reason"],
  compare: [...COMMON, "baseline", "candidate", "select", "cases"],
  rescore: [...COMMON, "label", "evaluator", "settings", "authorize-spend", "spend-cap"],
  run: [...COMMON, "mode", "spend-cap", "authorize-spend", "replay-from", "run-id", "output", "options"],
  restrict: [...COMMON, "reason"],
  unrestrict: COMMON,
};
const ARGUMENTS: Readonly<Record<string, { min: number; max: number; usage: string }>> = {
  check: { min: 1, max: 1, usage: "assay check <directory-or-manifest> [--json]" },
  import: { min: 1, max: 1, usage: "assay import <source-name-or-path>" },
  list: { min: 0, max: 0, usage: "assay list" },
  show: { min: 0, max: 1, usage: "assay show [<run-or-assessment-or-observation>]" },
  export: {
    min: 0,
    max: 0,
    usage:
      "assay export (--run <key> | --assessment <id> | --observation <id> | --all)... (--to <path> [--overwrite] [--allow-inside-repository] | --hosted <name>)",
  },
  delete: { min: 1, max: 1, usage: "assay delete <artifact-id> [--reason <text>]" },
  destination: {
    min: 2,
    max: 2,
    usage: "assay destination enable <name> [--reason <text>] | assay destination disable <name>",
  },
  compare: {
    min: 0,
    max: 0,
    usage:
      "assay compare --baseline <assessment-id> --candidate <assessment-id> [--select <record-id>]... [--cases <n|all>]",
  },
  rescore: {
    min: 1,
    max: 1,
    usage:
      "assay rescore <assessment-id> --label <text> --evaluator <id[@revision]> [--settings <json|@file>] [--authorize-spend [--spend-cap <usd>]]",
  },
  run: {
    min: 1,
    max: 1,
    usage:
      "assay run <suite> --mode mock|replay|live [--authorize-spend --spend-cap <usd>] [--replay-from <location>]... [--run-id <id>] [--output <path>] [--options <json|@file>]",
  },
  restrict: { min: 0, max: 0, usage: "assay restrict --reason <text>" },
  unrestrict: { min: 0, max: 0, usage: "assay unrestrict" },
};

/**
 * Runs one command line and returns the exit code. Output goes through `io`, so a test can capture
 * it and a real process can print it. Exit codes are listed in `EXIT`.
 */
export async function main(argv: readonly string[], io: Io): Promise<number> {
  const json = argv.includes("--json");
  try {
    return await run(argv, io);
  } catch (raw) {
    const error = toCliError(raw);
    if (json) {
      io.stderr(`${JSON.stringify(errorEnvelope(error))}\n`);
    } else {
      io.stderr(`assay: ${error.message}\n${error.hint === undefined ? "" : `  ${error.hint}\n`}`);
    }
    return error.code;
  }
}

async function run(argv: readonly string[], io: Io): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined || command === "help" || command === "--help" || command === "-h") {
    if (command === undefined) {
      io.stderr(USAGE);
      return EXIT.usage;
    }
    io.stdout(USAGE);
    return 0;
  }
  const allowed = ALLOWED[command];
  const shape = ARGUMENTS[command];
  if (allowed === undefined || shape === undefined) {
    throw new CliError(
      EXIT.usage,
      `unknown command ${JSON.stringify(command)}`,
      "run `assay --help` for the commands",
    );
  }

  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(rest);
  } catch (error) {
    throw new CliError(
      EXIT.usage,
      error instanceof Error ? error.message : String(error),
      `usage: ${shape.usage}`,
    );
  }
  const { values, positionals } = parsed;
  if (values.help === true) {
    io.stdout(USAGE);
    return 0;
  }
  for (const given of Object.keys(values)) {
    if (!allowed.includes(given)) {
      throw new CliError(EXIT.usage, `${command} does not take --${given}`, `usage: ${shape.usage}`);
    }
  }
  if (positionals.length < shape.min || positionals.length > shape.max) {
    throw new CliError(
      EXIT.usage,
      positionals.length < shape.min
        ? `${command} needs an argument`
        : `${command} takes no more than ${shape.max} argument(s)`,
      `usage: ${shape.usage}`,
    );
  }

  const options: Options = {
    config: values.config,
    store: values.store,
    json: values.json === true,
    arm: values.arm,
    artifacts: values.artifacts === true,
    members: values.members === true,
    trials: values.trials === true,
    reason: values.reason,
    baseline: values.baseline,
    candidate: values.candidate,
    select: values.select ?? [],
    cases: values.cases,
    label: values.label,
    evaluator: values.evaluator,
    settings: values.settings,
    authorizeSpend: values["authorize-spend"] === true,
    spendCap: values["spend-cap"],
    mode: values.mode,
    replayFrom: values["replay-from"] ?? [],
    runId: values["run-id"],
    output: values.output,
    runOptions: values.options,
    runs: values.run ?? [],
    assessments: values.assessment ?? [],
    observations: values.observation ?? [],
    all: values.all === true,
    to: values.to,
    hosted: values.hosted,
    overwrite: values.overwrite === true,
    allowInsideRepository: values["allow-inside-repository"] === true,
  };
  const first = positionals[0] as string;
  switch (command) {
    case "check":
      // An empty path would resolve to the working directory and could check some other manifest.
      if (first === "") {
        throw new CliError(EXIT.usage, "check needs a non-empty path", `usage: ${shape.usage}`);
      }
      return checkCommand(io, options.json, first);
    case "export":
      return exportCommand(io, options);
    case "delete":
      return deleteCommand(io, options, first);
    case "destination":
      return destinationCommand(io, options, first, positionals[1] as string);
    case "import":
      return importCommand(io, options, first);
    case "list":
      return listCommand(io, options);
    case "show":
      if (positionals.length === 0) {
        if (options.arm !== undefined || options.artifacts || options.members || options.trials) {
          throw new CliError(
            EXIT.usage,
            "--arm, --artifacts, --members, and --trials apply to a run, assessment or observation; with no argument, show prints the project's data controls",
            `usage: ${shape.usage}`,
          );
        }
        return controlsCommand(io, options);
      }
      return showCommand(io, options, first);
    case "compare":
      return compareCommand(io, options);
    case "rescore":
      return rescoreCommand(io, options, first);
    case "run":
      return runCommand(io, options, first);
    case "restrict":
      return restrictCommand(io, options);
    default:
      return unrestrictCommand(io, options);
  }
}

function parse(args: readonly string[]) {
  return parseArgs({
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      config: { type: "string" },
      store: { type: "string" },
      json: { type: "boolean" },
      arm: { type: "string" },
      artifacts: { type: "boolean" },
      members: { type: "boolean" },
      trials: { type: "boolean" },
      reason: { type: "string" },
      baseline: { type: "string" },
      candidate: { type: "string" },
      select: { type: "string", multiple: true },
      cases: { type: "string" },
      label: { type: "string" },
      evaluator: { type: "string" },
      settings: { type: "string" },
      "authorize-spend": { type: "boolean" },
      "spend-cap": { type: "string" },
      mode: { type: "string" },
      "replay-from": { type: "string", multiple: true },
      "run-id": { type: "string" },
      output: { type: "string" },
      options: { type: "string" },
      run: { type: "string", multiple: true },
      assessment: { type: "string", multiple: true },
      observation: { type: "string", multiple: true },
      all: { type: "boolean" },
      to: { type: "string" },
      hosted: { type: "string" },
      overwrite: { type: "boolean" },
      "allow-inside-repository": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
}
