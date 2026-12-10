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

Select `runs` by run key, `assessments` or `observations` by exact record ID, or `all` for every stored run and assessment. An empty selection, missing record, or wrong record kind throws `ExportSelectionError`. Access is checked before selection.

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

The same selection of unchanged evidence and artifact availability produces the same bytes. The bundle uses sorted keys and adds no export timestamp or generated ID. Building it uses several store reads, so a concurrent import can affect the result.

## The order, and what each step refuses

1. `store.requireAccess("export")`, for every destination and any selection, an empty one included. A restricted project is refused with the reason stored with the restriction (`ProjectRestrictedError`; for a hosted destination, `ExportRefusedError` with every reason), and nothing is read or written.
2. A **hosted** destination needs the project's opt-in for that destination (`store.enableDestination`), which is off by default: otherwise `ExportRefusedError` (check `destination_opt_in`). Even when enabled it ends in `HostedTransportNotImplementedError`: no hosted transport exists, so nothing is ever sent.
3. The selection must name something.
4. A **local** destination must be an absolute path that passes the [store's repository check](../../docs/store.md#location) (unless `allowInsideRepository`) and names a new file (unless `overwrite`). A refused path throws `ExportDestinationError`.
5. Assay writes a temporary file with owner-only permissions and publishes it once complete.

## Limits

A local export is a separate copy of project evidence. It includes record locators, which can contain local paths. It omits per-import sightings and artifact bytes. A deletion mark is per artifact version, so a different version pointing at the same removed file appears as `missing`.
