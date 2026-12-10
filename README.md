# Assay

Record and compare evaluation results across projects.

Assay keeps a local history of eval runs and their assessments. In a connected project, `assay import` records saved results that the project's adapter understands. An adapter can also expose the project's runner to `assay run` and its scorer to `assay rescore`. Each project owns its tests, scoring rules, and acceptance criteria.

Assay is early software. Use it from a checkout.

## Try it

Needs [Bun](https://bun.sh).

```sh
bun install
bun apps/cli/src/bin.ts --help
```

Follow the [first session](docs/README.md#a-first-session) to import a bundled eval, compare two variants, and inspect a changed case. See the [adapter guide](docs/adapters.md) to connect a project and the [specification](spec/README.md) for requirements and design decisions.

## Layout

- `apps/cli` parses arguments, calls the libraries, and formats output.
- `libs/` contains the record model, store, evaluation operations, and adapter SDK.

Run `bun run check` to verify a change.
