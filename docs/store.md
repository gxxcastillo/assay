# The store

One SQLite file per project, written through `bun:sqlite`, holding every record version, the references between them, and where each was read from.

## Location

By default `$XDG_DATA_HOME/assay/projects/<project>/store.sqlite`, or `~/.local/share/assay/projects/<project>/store.sqlite` when `XDG_DATA_HOME` is unset. Directories are created owner-only (0700) and the file 0600. A default location that would sit inside a git repository, or inside an agent working-memory directory, is refused (exit 7), so evidence cannot be committed by accident. Symbolic links are resolved first, so a data home that links into a work tree is refused too. Override it with `--store <path>` or `ASSAY_STORE` (the flag wins); an explicit path is used as given. There is no global index and no network path.

`list`, `show`, `compare`, and `export` never create a store: for a project that has none, `list` and `show` with no argument report that nothing has been imported (and the defaults), and `show` of a run, `compare`, and `export` exit 8. `import`, `restrict`, and `destination enable` create one.

## Guarantees

- An import is one transaction: a refused or interrupted import leaves no records and no relationships, and repeating it is safe.
- The same identity with different content is stored beside the first version and reported; the first stored version is the default read.
- Concurrent writers are serialized; a writer that waits more than five seconds fails with a "busy" error having written nothing.
- The store records its schema version and refuses a file written by a version this build does not read, newer or older, without changing it. A version 1 store (before copies could be deleted and hosted destinations enabled) is upgraded in place the first time a command that writes opens it; the upgrade only adds tables, so no record changes. A command that only reads (`list`, `show <run>`, `compare`, `export`) refuses a version 1 store with exit 7 and says what to do, and leaves it as it was; `assay show` with no argument is the exception: it states the restriction and reason as the file holds them, with no hosted destination enabled and no copy deleted (a version 1 store has neither), and does not upgrade it. Any command that writes does the upgrade: the natural one is to run `assay import <source>` again, which stores nothing new for a source that was already imported; `unrestrict`, `delete`, and `destination` upgrade it too. An older build refuses an upgraded store as newer, so copy the file first if you may need one.

## Access restriction

`assay restrict --reason "<why>"` marks the project as restricted in its store. While the mark is set every read of evidence (`list`, `show` of a run or assessment, `compare`) is refused with the reason, and so is `assay export`, whether to a file or toward a hosted destination, before it reads anything or writes a file; `rescore` and `run` are refused too. `assay show` with no argument still prints the restriction and the other data controls. `assay unrestrict` lifts it.

This guards against accidental exposure through Assay. It is not access control: a person who can read the store file can read what is in it, and the project that owns protected data remains responsible for its own rules.

## Copies Assay keeps, and deleting them

Assay keeps two kinds of copy: the records in the store, and, for an artifact whose custody is `captured`, the artifact's bytes in the copy area beside the store file (`<store file>.captured`). An artifact whose custody is `referenced` stays where the project keeps it; Assay never deletes it.

A captured copy can be deleted with `assay delete <artifact-id>` (the library's `store.deleteCopy`). The artifact record stays as it was, a mark in the store says when and why the copy was deleted, and every report shows the artifact as `deleted`, which is different from `missing` (nothing there, nobody said why) and `changed`. Nothing else in the store is rewritten, a comparison does not label what rested on the deleted copy, and deleting again changes nothing. The mark is written before the file is removed, so an interrupted delete is finished by running it again; in the rare case the store fails to save the mark after the file is gone, the artifact reads `missing` until a retry records the deletion, noting that no file was found to remove. Deleting is allowed while the project is restricted. A referenced artifact is refused and nothing of the project's is touched.

Single stored records cannot be deleted one at a time, because other records refer to them by digest. To delete everything Assay holds for a project, delete the project's store: the `store.sqlite` file (with its `-wal` and `-shm` files) and the `store.sqlite.captured` directory beside it.

No operation in this build writes a captured copy yet (there is no capture step), so the copy area is empty until one does. Custody `captured` is a claim that Assay placed the bytes in the copy area: a captured artifact is verified there and nowhere else, so an adapter that declares custody `captured` without Assay having placed the bytes reads `missing`, whatever its own files hold, and `assay delete` works only on a copy in the copy area.

## Hosted destinations

Assay sends no evidence to a hosted service unless you enabled that destination for the project, and there is no network code in Assay at all today. The opt-in is per project, per destination name, off by default, and set with `assay destination enable <name>` (and withdrawn with `assay destination disable <name>`); `assay show` and `assay list` state which are enabled. The enabled destinations are kept in the store, and are what the dispatch gate for `rescore` and `run` and `assay export --hosted` read. An export to a hosted destination that is not enabled is refused with a reason; one that is enabled still sends nothing, because no hosted transport exists.
