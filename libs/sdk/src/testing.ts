// What a consuming repository uses to test an adapter: the conformance suite, the temporary workspace
// and store helper, the reference adapter and fixtures, and `run`, which drives an adapter through
// Assay's dispatch gate as the CLI does. It imports `bun:test`, so only test files import it. Re-exports
// only; nothing is defined here.

export * from "@assay/testing";
export * from "@assay/testing/conformance";
export * from "@assay/testing/workspace";
export * from "@assay/run";
