# Assay record model

Adapters return plain, versioned records. Import record types, constructors such as `known` and `missing`, and identity helpers from `@assay/sdk`. The [TypeScript schema](src/records.ts) defines the fields and supported versions.

| Kind | What it records |
| --- | --- |
| `source` | A source system's evidence unit, its content digest and location, and the import attempt. |
| `run` | An execution in a project and suite, including its provenance, configuration, arms, and warnings. |
| `observation` | A trial's input identity, outcome, calls, and output artifact references. |
| `artifact` | A file's name, locator, digest, size, and custody. |
| `evaluation` | An evaluator's judgments of an exact observation version. |
| `assessment` | An evaluator's aggregate metrics and population of evaluation versions for a run or arm. |

A logical identity names the same source, run, trial, file, or judgment across imports. `recordId` names an exact version as `<kind>:sha256:<hex>`. It hashes canonical evidence content, excluding physical location and import metadata. Equal versions are reused; different content under the same logical identity is stored as a conflict. Use the ID of the exact version when linking an evaluation to the observation it judged or an assessment to its evaluations.

Use `known(value)` for recorded provenance and `missing(reason)` when the source did not record it. A metric can be `uncomputable`, and a call's cost can be `unknown`. Preserve genuine zero values as measurements. Calls carry live, mock, or replay origin. A trial that reuses an earlier observation links to it through `derivedFrom`.

A `referenced` artifact stays with the project. A `captured` artifact names a copy in Assay's [copy area](../../docs/store.md#copies-assay-keeps-and-deleting-them). Run warnings carry a code and message. The code `locked_evaluation_protocol` has [reassessment semantics](../assess/README.md#the-protocol-read-from-the-evidence), and the research-results reader reserves [its own warning codes](../results/README.md#the-manifest).
