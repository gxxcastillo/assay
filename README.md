# Assay

Record and compare evaluation results across projects.

Assay stores evaluation evidence locally. Project adapters translate existing results, and can also run evaluations or rescore saved outputs. Each project owns its evaluators and acceptance criteria.

Assay is early software. Use it from a checkout.

## Try it

Needs [Bun](https://bun.sh).

```sh
bun install
bun apps/cli/src/bin.ts --help
```

Follow the [first session](docs/README.md#a-first-session) to import and inspect evidence. See the [adapter guide](docs/adapters.md) to connect a project and the [specification](spec/README.md) for requirements and design decisions.

## Layout

- `apps/cli` parses arguments, calls the libraries, and formats output.
- `libs/` contains the record model, store, evaluation operations, and adapter SDK.

Run `bun run check` to verify a change.
