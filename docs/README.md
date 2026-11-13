# Assay user documentation

Assay records evaluation evidence from existing projects and lets you inspect it: which run, which configuration, which code state, what it cost, what failed, what was assessed and by whom. What runs today is the record-and-inspect core and comparison: `import`, `list`, `show`, `compare`, `restrict`, `unrestrict`. Reassessing and running through Assay are not implemented (see the [specification](../spec/README.md) for the intended design).

Everything here has been exercised on invented fixtures only. No adapter for a real project exists yet; adapters live in the project they read, not in this repository.

- [Configuration](configuration.md): the project file that names the adapter and the sources.
- [Commands](commands.md): what each command prints, how to read a comparison, and when each fails.
- [Store](store.md): where evidence is kept, access restriction, and the guarantees around imports.
- [Adapters and the conformance suite](adapters.md): what a project writes, and the check every adapter must pass.

## Install and run

Assay needs [Bun](https://bun.sh) (developed on 1.3). From a checkout:

```sh
bun install
bun run check          # type check, lint, format check, dependency-boundary check, tests
bun /path/to/assay/apps/cli/src/bin.ts --help
```

`apps/cli/package.json` declares a `bin` named `assay`; until a packaging route for consuming repositories is chosen, run the file above directly (an alias such as `alias assay='bun /path/to/assay/apps/cli/src/bin.ts'` is enough). Run it from the project that has an `assay.config.json`, or pass `--config`.

## A first session

With a project whose configuration names an adapter (see [configuration](configuration.md)):

```sh
assay import runs/2030-03-01-alpha     # a configured source name, or a path
assay list
assay show 2030-03-01-alpha --arm A1-terse
assay show 2030-03-01-alpha --json
assay compare --baseline assessment:sha256:<id> --candidate assessment:sha256:<id>
```

`compare` takes two assessment ids as printed by `list`. It reports what can be said about the pair, flags what limits it, and labels nothing as an improvement or a regression: a project's comparison policy is a library input and the command line has no way to supply one. See [commands](commands.md#assay-compare---baseline-assessment---candidate-assessment).

Nothing Assay does contacts a network service or spends money. Importing reads files and writes the local store.
