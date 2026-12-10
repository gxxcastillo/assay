# Assay

Record and compare evaluation results across projects.

The initial use cases are agent evaluations and vision-pipeline evaluations. Each project continues to define what it evaluates and what better means.

**Status:** early. The CLI and libraries work against a local store. Nothing is hosted, and no package is published to a registry.

Start with the [draft specification](spec/README.md).

## Try it

Needs [Bun](https://bun.sh).

```sh
bun install
bun run check                          # type check, lint, format, dependency boundary, tests
bun apps/cli/src/bin.ts --help
```

The [user documentation](docs/README.md) covers the project configuration, the commands, where evidence is stored, access restriction, and how an adapter is written and checked. A repository on the same machine uses Assay through one linked package, `@assay/sdk`: see [using Assay from another repository](docs/adapters.md#using-assay-from-another-repository).

## Layout

- `apps/cli`: the `assay` command (argument parsing, wiring, output; no domain logic).
- `libs/`: records, store, artifacts, adapter contract, inspect (the read side), compare, assess (reassessment), run (delegated runs), record (a project's own command importing its evidence in-process), results (the format a research script writes, its strict reader and mapping into records), export (bundles), git (repository state), sqlite-snapshot (read-only database snapshots), sdk (the one package other repositories link), and testing (conformance suite, reference adapter, synthetic fixtures). Apps import libs; libs never import apps.
- `spec/`: the draft specification.
