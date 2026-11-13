# The store

One SQLite file per project, written through `bun:sqlite`, holding every record version, the references between them, and where each was read from.

## Location

By default `$XDG_DATA_HOME/assay/projects/<project>/store.sqlite`, or `~/.local/share/assay/projects/<project>/store.sqlite` when `XDG_DATA_HOME` is unset. Directories are created owner-only (0700) and the file 0600. A default location that would sit inside a git repository, or inside an agent working-memory directory, is refused (exit 7), so evidence cannot be committed by accident. Symbolic links are resolved first, so a data home that links into a work tree is refused too. Override it with `--store <path>` or `ASSAY_STORE` (the flag wins); an explicit path is used as given. There is no global index and no network path.

`list`, `show`, and `compare` never create a store: for a project that has none, `list` reports that nothing has been imported and `show` and `compare` exit 8.

## Guarantees

- An import is one transaction: a refused or interrupted import leaves no records and no relationships, and repeating it is safe.
- The same identity with different content is stored beside the first version and reported; the first stored version is the default read.
- Concurrent writers are serialized; a writer that waits more than five seconds fails with a "busy" error having written nothing.
- The store records its schema version and refuses a file written by a version this build does not read, newer or older, without changing it. There is no migration yet.

## Access restriction

`assay restrict --reason "<why>"` marks the project as restricted in its store. While the mark is set every read of evidence (`list`, `show`, `compare`) is refused with the reason, and the future export will be refused the same way. `assay unrestrict` lifts it.

This guards against accidental exposure through Assay. It is not access control: a person who can read the store file can read what is in it, and the project that owns protected data remains responsible for its own rules.
