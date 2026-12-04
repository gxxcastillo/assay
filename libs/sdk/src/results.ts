// The research-results format: a project's adapter declares what it accepts (protocols, metrics,
// criteria, whether per-case results are allowed) and gets a strict reader that maps a producer's
// results into records. It needs no `bun:` module. Re-exports only; nothing is defined here.

export * from "@assay/results";
