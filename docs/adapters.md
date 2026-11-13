# Adapters and the conformance suite

An adapter translates one project's saved files into Assay records. It lives in the consuming repository, next to the code that knows the project's formats, and is named by the project's [configuration](configuration.md). Assay ships no adapter for a real project.

## What an adapter is

The contract (its fields, the duties of `import`, capability declarations, and the contract version) is specified in [the adapter contract as built](../spec/interfaces.md#the-adapter-contract-as-built). In short: the adapter declares its name, version, the source versions it reads, what it can do and which origins its evidence carries, and the meaning of each metric; its one operation, `import`, reads a source location and returns plain records. It never touches the store and never calls a paid or hosted service.

A module exports the adapter, or a factory for one:

```ts
import { CONTRACT_VERSION, defineAdapter } from "@assay/adapter-contract";

export default defineAdapter({
  name: "my-adapter",
  version: "1.0.0",
  contractVersion: CONTRACT_VERSION,
  system: "my-project",
  sourceVersions: ["1", "legacy"],
  capabilities: { /* operations, origins, capture, scenarioDigestCovers */ },
  metrics: [ /* name, unit, direction, aggregation */ ],
  async import(request) {
    /* read request.location; return { sourceVersion, records } */
  },
});
```

The `@assay/testing` package holds a small reference adapter (`referenceAdapter`) over an invented source format, with fixture builders; it shows the pieces an adapter has to get right.

## The conformance suite

The conformance suite is one set of checks every adapter must pass. It registers `bun:test` tests that run the adapter against fixtures you invent and a real SQLite store in a temp directory. It checks that the adapter:

- declares a compatible contract version and capabilities;
- emits valid records, named by the source's own identities (never generated ids, paths, or times);
- keeps its records within its declaration;
- refuses a source version it does not read;
- is a no-op when the same source is imported again;
- yields one execution when the same source is read from two locations;
- emits the same records every time;
- and, when you supply a way to alter a source, keeps an altered copy as a conflict.

Fixtures must be invented data, never real evidence.

A consuming repository runs it from a test file:

```ts
import { registerConformance } from "@assay/testing/conformance";
import { adapter } from "../src/adapter";

registerConformance(adapter, {
  valid: (directory) => {
    const run = writeMyRun(directory); // write an invented source under `directory`
    return { location: run.path, runs: [run.key], observations: run.observationKeys };
  },
  unsupportedVersion: (directory) => writeMyRunWithNewVersion(directory).path,
  alter: (location) => tamper(location), // optional
});
```

then `bun test`.

### Depending on the packages from another repository

Declare ordinary semver dependencies in the consuming repository's `package.json`: `@assay/adapter-contract` and `@assay/records` in `dependencies`, `@assay/testing` in `devDependencies`, each as `^0.1.0`. Nothing is published, so resolve them locally with `bun link`:

```sh
# once, in this repository (after `bun install`)
for lib in records store artifacts adapter-contract testing; do (cd libs/$lib && bun link); done

# in the consuming repository
bun link @assay/adapter-contract @assay/records @assay/testing
```

The consumer's `package.json` keeps its `^0.1.0` ranges; the links exist only in its `node_modules`, so moving to a registry later changes no code. The linked packages ship TypeScript source, so the consumer's `tsc` checks them under its own settings. Do not run a plain `bun install` for these packages in a consumer before linking: the names would be looked up on the public npm registry.
