# The store

Assay keeps one SQLite file per project. It stores record versions, their relationships, and where each version was read from.

## Location

The default is `$XDG_DATA_HOME/assay/projects/<project>/store.sqlite`, or `~/.local/share/assay/projects/<project>/store.sqlite` when `XDG_DATA_HOME` is unset or relative. Assay creates directories with mode 0700 and the file with 0600. The default path is refused if it has an ancestor that contains `.git` or is named `.agents`, either as written or after resolving symlinks. An explicit `--store <path>` or `ASSAY_STORE` overrides the default. The flag wins.

`list`, `show`, `compare`, and `export` open existing stores without creating them. With no store, `list` and `show` without an ID succeed. Evidence lookups, comparisons, and exports exit 8. An import, restriction, destination opt-in, or run with evidence to store can create the file.

## Guarantees

- An import commits records and relationships in one transaction. A refused or interrupted transaction commits none of them. Reimporting an identical source is safe. An identical copy at a new location adds that location.
- Conflicting versions keep the same logical identity. The first stored version is the default.
- Concurrent writers are serialized. A writer that hits the busy timeout (five seconds by default) fails without committing its records.

Write-capable opens migrate a version 1 store to version 2 by adding tables. Read-only evidence commands refuse an unmigrated version 1 store with exit 7. `assay show` without an ID can read its restriction without migrating it. To migrate, reopen with a write command such as `assay import` on an existing source. Back up the store first if an older Assay still needs to read it. Unsupported schema versions are refused without changes.

## Access restriction

`assay restrict --reason "<why>"` blocks evidence reads and exports through Assay and prevents `run` and `rescore` from dispatching. `assay show` without an ID still displays the controls. `assay unrestrict` lifts the restriction. Import can still write records.

The restriction guards Assay operations. Filesystem permissions govern who can read the SQLite file directly, and the project remains responsible for access to its source data.

## Copies Assay keeps, and deleting them

Assay keeps records in its store. It verifies a `captured` artifact only in the copy area beside the store file (`<store file>.captured`). A `referenced` artifact stays with the project. The current commands create no captured copies.

Use `assay delete <artifact-id>` to remove an Assay-owned copy. The store starts the deletion mark, removes the file, then commits the mark. The original records and digests remain intact. Reports show the artifact as `deleted`; comparisons withhold labels that depend on it. Repeating a successful delete returns the existing mark. If the file is removed but the mark fails to commit, the artifact reads `missing` until a retry records the deletion.

A deletion mark applies to one artifact version. If another version points to the same removed file, that version reads `missing`.

Individual records have digest references and cannot be deleted through Assay. To remove the project's whole Assay history, close processes using the store and remove the SQLite file, any `-wal` and `-shm` files, and the `.captured` directory. `assay show` gives the paths.

## Hosted destinations

Destination opt-in is off by default, per project and per destination name. `run` and `rescore` check it before dispatching an adapter that declares a hosted destination. The adapter is responsible for its own network calls. Assay has no hosted export transport, so enabling a destination never makes `export --hosted` send data. See [destination commands](commands.md#assay-destination-enable-name-and-assay-destination-disable-name).
