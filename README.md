# Assay

Assay is a proposed shared evaluation tool for recording evidence, assessing results, and comparing changes across projects.

The initial use cases come from Sobremesa's agent evaluations and Pho's vision and photo-workflow evaluations. Ossa is a prospective consumer. Each project continues to define what it evaluates and what better means.

**Status:** specification draft, plus a working record-and-inspect core exercised on invented fixtures: records, a local SQLite store, artifact verification, the adapter contract with a conformance suite and a reference adapter, a comparison library (counts, overlap, coverage, and comparability flags, with no improvement or regression labels unless a project supplies a policy to the library), a reassessment library (`rescore` of saved outputs through an adapter, behind a dispatch gate, recorded as a new assessment beside the original), a delegated-run library (`run` through the project's own runner, behind the same gate), an export library (a portable bundle of selected evidence with its relationships, to a local file), data controls (restricting a project's evidence from display and export, deleting Assay's own captured copies, and a per-project, off-by-default opt-in for hosted destinations), and a CLI with `import`, `list`, `show`, `compare`, `rescore`, `run`, `export`, `delete`, `destination`, `restrict`, and `unrestrict`. Adapters live in the project they read, not here; no hosted transport exists. The backend decision is made: a small custom library and CLI with its own local store, with adapters living in each consuming project (see [decisions](spec/decisions.md)). The design does not select an existing project's framework as its foundation.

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
- `libs/`: records, store, artifacts, adapter contract, inspect (the read side), compare, assess (reassessment), run (delegated runs), record (a project's own command importing its evidence in-process), results (the format a research script writes, its strict reader and mapping into records), export (bundles), and testing (conformance suite, reference adapter, synthetic fixtures). Apps import libs; libs never import apps.
- `spec/`: the draft specification.
