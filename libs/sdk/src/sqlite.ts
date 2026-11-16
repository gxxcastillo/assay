// Read-only snapshots of an application's live SQLite database, for an adapter that imports from one. It
// imports `bun:sqlite`, so it is its own entry point and the main entry point never reaches it. Re-exports
// only; nothing is defined here.

export * from "@assay/sqlite-snapshot";
