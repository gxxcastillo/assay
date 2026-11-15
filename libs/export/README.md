# @assay/export

Exports evidence from a project's store as a portable bundle, to a local file. It reads through the store's public interface and writes only the one destination file; it has no network code.

```ts
import { exportEvidence } from "@assay/export";

const result = await exportEvidence(
  store,
  { runs: [{ suite: "answers", key: { scheme: "native", runId: "alpha-2030-03-01" } }] },
  { kind: "local", path: "/private/place/outside/any/repository/evidence.json" },
);
result.bundle; // the plain data that was written
result.digest; // the digest of its canonical content
```

## The selection

Explicit things, never "whatever looks relevant": `runs` (run keys), `assessments` (exact record ids), `observations` (exact record ids), or `all` (every stored run and assessment). An empty selection, something not stored, or an id of the wrong kind throws `ExportSelectionError` before anything is read or written (a restricted project is refused first).

- A run brings all its observations (every stored version), their evaluations, and its assessments.
- An assessment brings its member evaluations, the observations they judged, the populations it supersedes, and its run.
- An observation brings its run, its output artifacts, and the observation it derives from.

Whatever a record points at is included, and so is every stored version of every identity reached, so both sides of a conflict travel together.

## The bundle

`format: "assay-evidence-bundle"`, `formatVersion: 1`, and:

- `records`: every record exactly as stored, ordered by its id. The id is the digest of the record's content, so a reader can recompute it.
- `identities`: each logical thing, its versions in the order stored, and whether they conflict.
- `relations`: every exact-version reference between records of the bundle.
- `artifacts`: for every artifact the records name, its custody and its availability (`captured`, `referenced`, `changed`, `missing`, `unverifiable`, or `deleted`), verified when the bundle was built, and `bytes: "not_included"`.
- `deletions`: copies the user deleted, with when and why.
- `completeness`: `selfContained` is true only when no artifact is named. **Artifact bytes are never exported**, so any named artifact makes the bundle not self-contained, and `artifacts.unavailable` counts those that cannot be had as recorded.

The same selection of the same store is the same bytes: keys are sorted and nothing reads a clock or generates an id.

## The order, and what each step refuses

1. `store.requireAccess("export")`, for every destination and any selection, an empty one included. A restricted project is refused with the reason stored with the restriction (`ProjectRestrictedError`; for a hosted destination, `ExportRefusedError` with every reason), and nothing is read or written.
2. A **hosted** destination needs the project's opt-in for that destination (`store.enableDestination`), which is off by default: otherwise `ExportRefusedError` (check `destination_opt_in`). Even when enabled it ends in `HostedTransportNotImplementedError`: no hosted transport exists, so nothing is ever sent.
3. The selection must name something.
4. A **local** destination must be an absolute path outside every git repository and the agent memory directory (unless `allowInsideRepository`), and not an existing file (unless `overwrite`): `ExportDestinationError`.
5. The bundle is built and written owner-only through a temporary file, so a failure leaves no file.

Records are exported as stored, including the locators they were read from, which can name paths on this machine. Sightings (where and when each import read a record) are not exported.
