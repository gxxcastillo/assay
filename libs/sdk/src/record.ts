// Recording a project's own eval evidence in Assay's store from inside the eval command, for a project
// that keeps its runner and its native files and wants them imported without a separate `assay import`.
// It imports `bun:sqlite` (through the store), so it is its own entry point and the main entry point
// never reaches it. Re-exports only; nothing is defined here.

export * from "@assay/record";
