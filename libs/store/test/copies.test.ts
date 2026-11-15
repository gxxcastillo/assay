import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, test } from "bun:test";
import { canonicalJson, recordId } from "@assay/records";
import type { ArtifactRecord, RecordId } from "@assay/records";
import { ArtifactNotStoredError, NotAssayCopyError, ProjectRestrictedError } from "../src/index";
import type { Store } from "../src/index";
import { digestOf, unit } from "./fixtures";
import { useWorkspace } from "./helpers";

// Deleting Assay's own copies: what is removed, what is never touched, and that no other record moves.

const workspace = useWorkspace();

/** Every stored version of every record, as exactly the text stored, to show nothing else changed. */
function everything(store: Store): string[] {
  const out: string[] = [];
  for (const summary of store.listRuns()) {
    const ids = [
      ...(summary.evidence?.versions ?? []),
      ...store.listObservations({ run: summary.ref }).flatMap((o) => o.versions),
      ...store.listEvaluations({ run: summary.ref }).flatMap((e) => e.versions),
      ...store.listAssessments({ run: summary.ref }).flatMap((a) => a.versions),
    ].map((v) => v.id);
    for (const id of ids) out.push(`${id} ${canonicalJson(store.getVersion(id)?.record)}`);
  }
  return out.sort();
}

/** An import of a unit whose artifacts are captured, with each artifact's bytes placed in the copy area. */
function capturedUnit(store: Store) {
  const imported = unit({ custody: "captured" });
  store.importRecords(imported.records);
  for (const artifact of imported.artifacts) {
    const path = join(store.copyArea, artifact.locator);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `bytes of ${artifact.name}`);
  }
  return imported;
}

const idOf = (artifact: ArtifactRecord): RecordId<"artifact"> => recordId(artifact);

describe("deleting a captured copy", () => {
  test("removes the copy, marks the artifact deleted, and leaves every other record byte for byte as it was", () => {
    const store = workspace.open();
    const imported = capturedUnit(store);
    const [first, second] = imported.artifacts;
    if (first === undefined || second === undefined) throw new Error("fixture is empty");
    const before = everything(store);
    const countsBefore = JSON.stringify(store.counts());

    const outcome = store.deleteCopy(idOf(first), { reason: "no longer needed" });

    expect(outcome.result).toBe("deleted");
    expect(outcome.deletion).toMatchObject({
      artifact: idOf(first),
      reason: "no longer needed",
      bytesRemoved: true,
    });
    expect(existsSync(join(store.copyArea, first.locator))).toBe(false);
    expect(existsSync(join(store.copyArea, second.locator))).toBe(true);
    expect(everything(store)).toEqual(before);
    expect(JSON.stringify(store.counts())).toBe(countsBefore);
    // The artifact record itself is the evidence it always was.
    expect(store.getVersion(idOf(first))?.record).toEqual(first);
    expect(store.deletions().map((d) => d.artifact)).toEqual([idOf(first)]);
  });

  test("is idempotent: repeating it changes nothing and returns the first mark", () => {
    let tick = 0;
    const store = workspace.open(undefined, { clock: () => new Date(Date.UTC(2031, 0, 1, 0, 0, tick++)) });
    const imported = capturedUnit(store);
    const artifact = imported.artifacts[0] as ArtifactRecord;

    const first = store.deleteCopy(idOf(artifact), { reason: "first" });
    const again = store.deleteCopy(idOf(artifact), { reason: "second" });
    const third = store.deleteCopy(idOf(artifact));

    expect(first.result).toBe("deleted");
    expect(again).toEqual({ result: "already_deleted", deletion: first.deletion });
    expect(third).toEqual({ result: "already_deleted", deletion: first.deletion });
    expect(store.deletions()).toHaveLength(1);
  });

  test("marks a copy that was already gone, and says no file was removed", () => {
    const store = workspace.open();
    const imported = capturedUnit(store);
    const artifact = imported.artifacts[0] as ArtifactRecord;
    const path = join(store.copyArea, artifact.locator);
    // Removed by hand, or an earlier attempt that was interrupted after the file went.
    writeFileSync(path, "x");
    unlinkSync(path);

    const outcome = store.deleteCopy(idOf(artifact));
    expect(outcome.deletion.bytesRemoved).toBe(false);
    expect(outcome.result).toBe("deleted");
  });

  test("a failure to remove the file leaves no mark, and a retry finishes the job", () => {
    const store = workspace.open();
    const imported = capturedUnit(store);
    const artifact = imported.artifacts[0] as ArtifactRecord;
    const directory = dirname(join(store.copyArea, artifact.locator));
    chmodSync(directory, 0o500);
    try {
      expect(() => store.deleteCopy(idOf(artifact))).toThrow();
      expect(store.deletions()).toEqual([]);
      expect(existsSync(join(store.copyArea, artifact.locator))).toBe(true);
    } finally {
      chmodSync(directory, 0o700);
    }
    expect(store.deleteCopy(idOf(artifact)).result).toBe("deleted");
    expect(existsSync(join(store.copyArea, artifact.locator))).toBe(false);
  });

  test("a failure to write the mark leaves the file in place, and a retry finishes the job", () => {
    const store = workspace.open();
    const imported = capturedUnit(store);
    const artifact = imported.artifacts[0] as ArtifactRecord;
    const path = join(store.copyArea, artifact.locator);
    // A real database condition: the mark cannot be written.
    const raw = new Database(store.path);
    raw.run(
      "CREATE TRIGGER refuse_mark BEFORE INSERT ON copy_deletions BEGIN SELECT RAISE(ABORT, 'no mark'); END",
    );

    expect(() => store.deleteCopy(idOf(artifact))).toThrow("no mark");
    expect(existsSync(path)).toBe(true);
    expect(store.deletions()).toEqual([]);

    raw.run("DROP TRIGGER refuse_mark");
    raw.close();
    const outcome = store.deleteCopy(idOf(artifact));
    expect(outcome.deletion.bytesRemoved).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  test("a commit that fails after the file went leaves no mark, and a retry records one that says no file was found", () => {
    const store = workspace.open();
    const imported = capturedUnit(store);
    const artifact = imported.artifacts[0] as ArtifactRecord;
    const path = join(store.copyArea, artifact.locator);
    // A real commit failure: the mark's insert queues a deferred foreign-key violation, which only the
    // commit reports, after the file has been removed.
    const raw = new Database(store.path);
    raw.run("CREATE TABLE hold (x TEXT REFERENCES nowhere(id) DEFERRABLE INITIALLY DEFERRED)");
    raw.run("CREATE TABLE nowhere (id TEXT PRIMARY KEY)");
    raw.run(
      "CREATE TRIGGER hold_commit AFTER INSERT ON copy_deletions BEGIN INSERT INTO hold VALUES ('x'); END",
    );

    expect(() => store.deleteCopy(idOf(artifact))).toThrow();
    expect(existsSync(path)).toBe(false);
    expect(store.deletions()).toEqual([]);

    raw.run("DROP TRIGGER hold_commit");
    raw.close();
    const retry = store.deleteCopy(idOf(artifact));
    expect(retry.result).toBe("deleted");
    expect(retry.deletion.bytesRemoved).toBe(false);
    expect(store.deletions()).toHaveLength(1);
  });

  test("is allowed while the project is restricted, and its marks stay unreadable until the restriction is lifted", () => {
    const store = workspace.open();
    const imported = capturedUnit(store);
    const artifact = imported.artifacts[0] as ArtifactRecord;
    store.restrict("held-out material");

    const outcome = store.deleteCopy(idOf(artifact));
    expect(outcome.result).toBe("deleted");
    expect(existsSync(join(store.copyArea, artifact.locator))).toBe(false);
    expect(() => store.deletions()).toThrow(ProjectRestrictedError);

    store.lift();
    expect(store.deletions()).toHaveLength(1);
  });
});

describe("what is never deleted", () => {
  const standalone = (name: string, custody: "captured" | "referenced", locator: string): ArtifactRecord => ({
    kind: "artifact",
    schemaVersion: 1,
    project: "demo",
    scope: "run-1",
    name,
    contentDigest: digestOf(name),
    size: 10,
    custody,
    locator,
  });

  test("a referenced artifact's bytes stay where the project keeps them", () => {
    const store = workspace.open();
    const project = workspace.directory();
    const theirs = join(project, "outputs.txt");
    writeFileSync(theirs, "the project's own file");
    const artifact = standalone("outputs.txt", "referenced", theirs);
    store.importRecords([artifact]);

    expect(() => store.deleteCopy(idOf(artifact))).toThrow(NotAssayCopyError);
    expect(existsSync(theirs)).toBe(true);
    expect(store.deletions()).toEqual([]);
  });

  test("a captured artifact whose locator leaves the copy area is not Assay's to delete", () => {
    const store = workspace.open();
    const project = workspace.directory();
    const theirs = join(project, "outputs.txt");
    writeFileSync(theirs, "the project's own file");
    const escaping = [theirs, "../../../outputs.txt", `../${theirs}`].map((locator, index) =>
      standalone(`escape-${index}`, "captured", locator),
    );
    store.importRecords(escaping);
    for (const artifact of escaping) {
      expect(() => store.deleteCopy(idOf(artifact))).toThrow(NotAssayCopyError);
    }
    expect(existsSync(theirs)).toBe(true);
    expect(store.deletions()).toEqual([]);
  });

  test("a link inside the copy area that points outside is not followed", () => {
    const store = workspace.open();
    const project = workspace.directory();
    const theirs = join(project, "kept.txt");
    writeFileSync(theirs, "the project's own file");
    mkdirSync(store.copyArea, { recursive: true });
    symlinkSync(project, join(store.copyArea, "elsewhere"));
    // A file reached through a linked directory, and a link that is itself the file.
    symlinkSync(theirs, join(store.copyArea, "link.txt"));
    const throughDirectory = standalone("a", "captured", "elsewhere/kept.txt");
    const asLink = standalone("b", "captured", "link.txt");
    store.importRecords([throughDirectory, asLink]);

    expect(() => store.deleteCopy(idOf(throughDirectory))).toThrow(NotAssayCopyError);
    expect(existsSync(theirs)).toBe(true);

    // Deleting the link removes the link, never what it points at.
    expect(store.deleteCopy(idOf(asLink)).deletion.bytesRemoved).toBe(true);
    expect(existsSync(theirs)).toBe(true);
    expect(existsSync(join(store.copyArea, "link.txt"))).toBe(false);
  });

  test("an id that is not a stored artifact is refused", () => {
    const store = workspace.open();
    const imported = unit();
    store.importRecords(imported.records);
    expect(() => store.deleteCopy(`artifact:${digestOf("nothing")}`)).toThrow(ArtifactNotStoredError);
    expect(() => store.deleteCopy(recordId(imported.run) as unknown as RecordId<"artifact">)).toThrow(
      ArtifactNotStoredError,
    );
  });
});

describe("hosted-destination opt-in", () => {
  test("is off by default, per project, with when and why once enabled, and readable while restricted", () => {
    let tick = 0;
    const store = workspace.open(undefined, { clock: () => new Date(Date.UTC(2031, 0, 1, 0, 0, tick++)) });
    expect(store.destinations()).toEqual([]);

    const enabled = store.enableDestination("judge-cloud", "approved by the owner");
    expect(enabled).toEqual({
      destination: "judge-cloud",
      since: "2031-01-01T00:00:00.000Z",
      reason: "approved by the owner",
    });
    store.enableDestination("archive");
    store.restrict("held-out material");
    expect(store.destinations().map((d) => d.destination)).toEqual(["archive", "judge-cloud"]);
  });

  test("enabling twice changes nothing, disabling turns it off, and the state survives reopening", () => {
    const store = workspace.open();
    const first = store.enableDestination("judge-cloud", "because");
    expect(store.enableDestination("judge-cloud", "another reason")).toEqual(first);
    const reopened = workspace.open(store.path);
    expect(reopened.destinations()).toEqual([first]);

    expect(store.disableDestination("judge-cloud")).toBe(true);
    expect(store.disableDestination("judge-cloud")).toBe(false);
    expect(reopened.destinations()).toEqual([]);
  });

  test("needs a name", () => {
    const store = workspace.open();
    expect(() => store.enableDestination("  ")).toThrow(RangeError);
    expect(store.destinations()).toEqual([]);
  });
});
