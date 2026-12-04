# Assay user documentation

Assay records evaluation evidence from existing projects and lets you inspect it: which run, which configuration, which code state, what it cost, what failed, what was assessed and by whom. What runs today: `import`, `list`, `show`, and `compare` (record, inspect, and compare); `rescore` (score saved outputs again through the project's adapter, behind a dispatch gate, as a new assessment beside the original; the library is `@assay/assess`); `run` (delegate a run to the project's own runner through its adapter, behind the same gate, and store what it wrote; the library is `@assay/run`); `export` (write selected evidence, with its relationships, as a bundle in a local file; the library is `@assay/export`); and the data controls: `restrict` and `unrestrict` (refuse to show or export a project's evidence), `delete` (delete Assay's own captured copy of an artifact), and `destination enable` and `destination disable` (the per-project opt-in for a hosted destination, off by default). `show` with no argument states a project's controls. Nothing hosted is implemented: there is no hosted transport, and Assay has no network code. See the [specification](../spec/README.md) for the intended design.

Assay's own tests use invented fixtures only. Adapters live in the project they read, not in this repository.

- [Configuration](configuration.md): the project file that names the adapter and the sources.
- [Commands](commands.md): what each command prints, how to read a comparison, and when each fails.
- [Store](store.md): where evidence is kept, access restriction, and the guarantees around imports.
- [Adapters and the conformance suite](adapters.md): what a project writes, and the check every adapter must pass.
- [Research results](../libs/results/README.md): the format a research script writes so that its project's adapter can import the results, per case or in totals.

## Install and run

Assay needs [Bun](https://bun.sh) (developed on 1.3). From an Assay checkout:

```sh
bun install
bun run check          # type check, lint, format check, dependency-boundary check, tests
bun apps/cli/src/bin.ts --help
```

To use Assay from another repository on the same machine, link one package, `@assay/sdk`: see [using Assay from another repository](adapters.md#using-assay-from-another-repository). The commands below are the same either way; run the CLI from the project that has an `assay.config.json`, or pass `--config`. From the project's own directory the CLI is `bun <path to the Assay checkout>/apps/cli/src/bin.ts <command>`; the examples write it as `assay <command>`.

## A first session

With a project whose configuration names an adapter (see [configuration](configuration.md)):

```sh
assay import runs/2030-03-01-alpha     # a configured source name, or a path
assay list
assay show 2030-03-01-alpha --arm A1-terse
assay show 2030-03-01-alpha --json
assay compare --baseline assessment:sha256:<id> --candidate assessment:sha256:<id>
assay rescore assessment:sha256:<id> --label corrected --evaluator gates@4
assay export --run 2030-03-01-alpha --to /private/place/evidence.json
assay show                             # restriction, hosted opt-in, where Assay keeps its copies
```

`compare` takes two assessment ids as printed by `list`. It reports what can be said about the pair, flags what limits it, and labels nothing as an improvement or a regression: a project's comparison policy is a library input and the command line has no way to supply one. See [commands](commands.md#assay-compare---baseline-assessment---candidate-assessment).

`rescore` asks the project's adapter to score an assessment's saved outputs again and stores the result as a new assessment; the original is never changed. See [commands](commands.md#assay-rescore-assessment---label-text---evaluator-idrevision).

`export` writes a bundle of the evidence you select to a file you name, never inside a git repository unless you say so, never from a restricted project, and never with the artifacts' bytes: the bundle says which artifacts it names and whether each can still be had, and says it is not self-contained when it names any. See [commands](commands.md#assay-export).

Assay itself contacts no network service. Importing reads files and writes the local store. Only `rescore` and `run` run anything of the project's (the adapter's scorer, or its runner), and they spend money only when you pass `--authorize-spend` (a live run also needs `--spend-cap`) and the adapter declares that it can; one that would send evidence to a hosted service is refused unless you enabled that destination for the project with `assay destination enable`.
