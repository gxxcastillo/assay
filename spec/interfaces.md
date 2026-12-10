# Interface boundaries

The CLI resolves project configuration and arguments, calls the libraries, and formats their reports. The libraries own evidence validation, identity, comparison, dispatch checks, and storage. The project supplies an adapter for its sources, runner, scorer, and protocols.

## The adapter contract

Adapters use [`@assay/sdk`](../docs/adapters.md#using-assay-from-another-repository). Its main entry point exposes [contract types and validators](../libs/adapter-contract/src/index.ts) and [record model](../libs/records/README.md) without loading SQLite or the conformance suite.

An adapter translates its source into records. Assay supplies the project and import time, verifies the declared contract version, and commits the resulting batch. See the [adapter guide](../docs/adapters.md#import-duties) for import duties and conformance checks.

## The research-results format and reader

The producer writes the [versioned manifest and evidence](../libs/results/README.md). The adapter chooses which protocols and metrics to accept, including whether a protocol may supply per-case data. The shared reader validates the declaration and files and maps them to ordinary records. A [named addition](../libs/results/README.md#adding-to-a-recorded-execution) can attach another scoring to the same execution.

A producer can [check a manifest](../libs/results/README.md#checking-a-manifest-before-import) before an adapter accepts its protocol. That check covers the format version and schema alone: it opens only the manifest, uses no declaration, project, or store, and reports the checks left to import. The adapter's declaration still decides whether anything else the manifest names is read.

## The comparison library

[`@assay/compare`](../libs/compare/README.md) reads two explicit assessment versions through the store. It reports alignment, coverage, comparable deltas, and evidence links as plain data. The workspace library accepts a policy within its evidence gates. The CLI supplies no policy, and the consumer SDK exports policy types only.

## Rescore

[`@assay/assess`](../libs/assess/README.md) checks permission and protocol, verifies saved outputs, then asks the adapter to score the verified evidence. The resulting assessment and its attempt are added alongside the original. Projects may also record a separately computed assessment through the library. The [adapter guide](../docs/adapters.md#offering-assess) explains what a scorer receives and returns.

## Run

[`@assay/run`](../libs/run/README.md) checks permission, destination, mode, and spend before dispatching the project's runner. The runner writes its native evidence. The adapter's import method reads it back, and Assay records the attempt alongside it. The adapter owns cancellation, evidence capture, and spend enforcement. The [adapter guide](../docs/adapters.md#offering-run) describes those duties.

## Export and data controls

[`@assay/export`](../libs/export/README.md) exports the selected record relationships and artifact availability, with access and destination checks before reading the evidence. Artifact bytes stay with their custodian. The [store guide](../docs/store.md) explains access restrictions, destination opt-ins, and the custody and deletion rules.

## The CLI

The [command reference](../docs/commands.md) documents flags, report fields, and exit codes for the shipped CLI. See [project configuration](../docs/configuration.md) for how it resolves and loads an adapter.
