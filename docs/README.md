# Assay user documentation

Use Assay to import evaluation evidence into a local store, inspect what produced a result, and compare assessments.

- [Configuration](configuration.md) explains how a project names its adapter and sources.
- [Commands](commands.md) covers arguments, reports, and exit codes.
- [Store](store.md) covers location, imports, restrictions, and retained copies.
- [Adapters](adapters.md) covers integration, SDK setup, and conformance tests.
- [Research results](../libs/results/README.md) specifies the format a research script can write for import.

## A first session

[Install Assay from a checkout](../README.md#try-it) and run the commands below from its root in the same shell. The [bundled example](../libs/results/examples/per-case) evaluates two ways of answering the same three questions. One variant shares a reading across questions, and the other makes a separate reading for each question. The example is already scored, so the walkthrough makes no model calls.

### Set up and import

Create a temporary project configuration and store for the walkthrough. The configuration points Assay to the example adapter, which translates the saved results into Assay records.

```sh
assay_demo_dir=$(mktemp -d)
bun -e 'console.log(JSON.stringify({
  version: 1,
  project: "walkthrough",
  adapter: {
    module: `${process.cwd()}/libs/results/examples/adapter.ts`,
    options: { example: "per-case" }
  },
  sources: []
}))' > "$assay_demo_dir/assay.config.json"

assay_demo() {
  bun apps/cli/src/bin.ts "$@" \
    --config "$assay_demo_dir/assay.config.json" \
    --store "$assay_demo_dir/store.sqlite"
}

assay_demo import libs/results/examples/per-case
assay_demo list
```

`list` shows one **run**, which records what happened during the eval. It has two **arms**, one for each variant. Each arm was scored with a strict and a lenient rule, producing four **assessments**. An assessment records the judgments and metrics for one arm under one scoring rule.

### Compare the two arms

In the `ASSESSMENTS` section, find the two rows labeled `strict` and copy their `assessment:sha256:…` IDs. Use `model-a/shared` as the baseline and `model-a/independent` as the candidate. The bundled example prints the IDs used below. If yours differ, use the ones from `list`.

```mermaid
flowchart TD
    accTitle: Assessments in the bundled reading study
    accDescr: The run has shared and independent arms with two assessments each. The comparison uses the shared strict assessment as baseline and the independent strict assessment as candidate.

    run["Reading study run"] --> shared["model-a/shared"]
    run --> independent["model-a/independent"]
    shared --> baseline["strict · baseline"]
    shared --> sharedLenient["lenient"]
    independent --> candidate["strict · candidate"]
    independent --> independentLenient["lenient"]

    classDef selected stroke-width:3px;
    class baseline,candidate selected;
```

```sh
assay_demo compare \
  --baseline assessment:sha256:ed62a4aa01f4 \
  --candidate assessment:sha256:d452d68c5728
```

The report marks the comparison **incomplete**. It matches all three questions, but one candidate trial failed before producing an answer, so only two questions were assessed on both sides. The report still shows the metric counts and which cases differ. This is why it helps to read coverage before interpreting a score delta.

### Inspect a changed case

In `CASES`, find `q1/w1+w2`. Both arms completed this question. The strict citation check passed for the baseline and was marked `not met` for the candidate. Copy the candidate's `observation:sha256:…` ID, which identifies that specific trial, and inspect its evidence.

```sh
assay_demo show observation:sha256:e905c615efbe --artifacts
```

`show` lists `evidence/answers.jsonl` and `evidence/readings-by-case.jsonl` as referenced files. Assay checks their digests against the files on disk. You can open them in `libs/results/examples/per-case` and look up `q1/w1+w2` for the `model-a/independent` arm.

### Use Assay in a connected project

From a project with an `assay.config.json`, use its `assay` script if it has one, or set this alias with your Assay checkout's absolute path.

```sh
alias assay='bun "/path/to/assay/apps/cli/src/bin.ts"'
```

Use `assay import` with a source your project's adapter reads. To see the project's store path and access controls, run `assay show` without an ID. If the adapter supports `run` or `rescore`, you can also ask it to launch an eval or judge saved outputs. See the [command reference](commands.md) for options and spend controls.
