# Project configuration

A project is described by one JSON file in its own repository, usually `assay.config.json` at the root:

```json
{
  "version": 1,
  "project": "sobremesa",
  "adapter": {
    "module": "./tools/assay-adapter.ts",
    "export": "createAdapter",
    "options": { "suite": "answers" }
  },
  "sources": [{ "name": "latest", "location": "runs/latest" }]
}
```

| Field | Meaning |
| --- | --- |
| `version` | Always `1`. |
| `project` | The project id. It names the project's store, so it uses letters, digits, `.`, `_` and `-`, starts with a letter or digit, and is at most 64 characters. |
| `adapter.module` | The adapter module: a path (relative paths are relative to this file) or a package name (resolved from this file's directory). |
| `adapter.export` | Which export holds the adapter. Defaults to the module's default export. |
| `adapter.options` | Plain JSON handed to the adapter when its export is a factory. |
| `sources` | Named locations. `assay import <name>` reads the named one; a path works too. Relative locations are relative to this file. |

Every problem in an invalid file is reported at once, with its path.

## How the file is found

1. The `--config <path>` flag.
2. The `ASSAY_CONFIG` environment variable.
3. `assay.config.json` in the working directory, or in the nearest parent directory that has one.

Relative paths given by flag or variable are relative to the working directory. If nothing is found the command exits with code 3 and says where it looked.

## How the adapter module is loaded

The CLI imports `adapter.module` in its own process. The adapter is the export named by `adapter.export` (default: the default export). If that export is a function it is called as a factory with `adapter.options` (`{}` when absent) and may return the adapter or a promise of it. The result is checked with `defineAdapter`: an adapter that declares a contract version this build does not support, or whose declaration is malformed, is refused (exit code 4) before any source is read and before a store is created.

Importing a module runs its code with your permissions, so a configuration should be trusted as much as the repository it lives in. Assay ships no adapter.

## Where the store goes

Not in the configuration. See [store](store.md).
