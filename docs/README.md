# Assay user documentation

Use Assay to import evaluation evidence into a local store, inspect what produced a result, and compare assessments.

- [Configuration](configuration.md) explains how a project names its adapter and sources.
- [Commands](commands.md) covers arguments, reports, and exit codes.
- [Store](store.md) covers location, imports, restrictions, and retained copies.
- [Adapters](adapters.md) covers integration, SDK setup, and conformance tests.
- [Research results](../libs/results/README.md) specifies the format a research script can write for import.

## A first session

[Install Assay from a checkout](../README.md#try-it). In a project with an `assay.config.json`, set this alias in your shell using the checkout's absolute path:

```sh
alias assay='bun "/path/to/assay/apps/cli/src/bin.ts"'
```

Replace the example source path with a source your adapter reads. Copy the run key or record id from `list` into `show`.

```sh
assay import runs/2030-03-01-alpha
assay list
assay show 2030-03-01-alpha --artifacts
```

Use the assessment IDs from `list` to [compare a baseline and candidate](commands.md#assay-compare---baseline-assessment---candidate-assessment). To see the store path and its access controls, run `assay show` without an ID.

Import calls the project's adapter to read saved evidence. The commands that ask an adapter to run an evaluation or score outputs are `run` and `rescore`. If either can spend, it requires `--authorize-spend`. A live run also requires a cap.
