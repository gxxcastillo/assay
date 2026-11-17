import { describe, expect, test } from "bun:test";
import {
  IncompatibleContractError,
  InvalidAdapterError,
  SourceFormatError,
  UnsupportedSourceVersionError,
} from "@assay/adapter-contract";
import {
  ImportRejectedError,
  NotAStoreError,
  StoreBusyError,
  StoreLocationError,
  StoreNeedsUpgradeError,
  StoreProjectMismatchError,
  UnsupportedStoreVersionError,
} from "@assay/store";
import { RecordingConfigError, describeRecordingFailure } from "../src/index";

// Each typed failure gets one line a command can print as a warning. The line says what happened and
// that retrying is safe; the caller adds its own retry command, so none appears here, and no record
// content does either.

const SECRET = "SECRET-RECORD-CONTENT";

const failures: [string, unknown, RegExp][] = [
  ["StoreBusyError", new StoreBusyError("/data/store.sqlite", 5000), /another writer.*\/data\/store\.sqlite/],
  [
    "UnsupportedStoreVersionError",
    new UnsupportedStoreVersionError("/data/store.sqlite", 99, [1, 2]),
    /schema version 99.*newer Assay/,
  ],
  ["StoreNeedsUpgradeError", new StoreNeedsUpgradeError("/data/store.sqlite", 1), /schema version 1/],
  [
    "NotAStoreError",
    new NotAStoreError("/data/other.db", "no tables"),
    /\/data\/other\.db is not an Assay store/,
  ],
  [
    "StoreProjectMismatchError",
    new StoreProjectMismatchError("/data/store.sqlite", "one", "two"),
    /belongs to project "one", not "two"/,
  ],
  [
    "StoreLocationError",
    new StoreLocationError("cannot work out the default store location"),
    /default store location/,
  ],
  [
    "ImportRejectedError",
    new ImportRejectedError([
      { index: 0, code: "invalid_record", message: `not valid ${SECRET}` },
      { index: 1, code: "wrong_project", message: `wrong ${SECRET}` },
      { code: "invalid_record", message: SECRET },
    ]),
    /refused it as a whole \(3 problems: invalid_record, wrong_project\).*nothing was stored/,
  ],
  [
    "RecordingConfigError",
    new RecordingConfigError("no project configuration found: there is no assay.config.json in /work"),
    /no project configuration found/,
  ],
  [
    "SourceFormatError",
    new SourceFormatError("/runs/one", "run.json is not valid JSON"),
    /cannot read \/runs\/one/,
  ],
  [
    "UnsupportedSourceVersionError",
    new UnsupportedSourceVersionError("reference", "7", ["1", "2"]),
    /reference/,
  ],
  ["IncompatibleContractError", new IncompatibleContractError("reference", 0, [1]), /reference/],
  ["InvalidAdapterError", new InvalidAdapterError("reference", ["no name"]), /not a valid adapter/],
];

describe("describeRecordingFailure", () => {
  for (const [name, error, says] of failures) {
    test(`${name}: one line that says what happened and that retrying is safe`, () => {
      const line = describeRecordingFailure(error);
      expect(line).toMatch(says);
      expect(line).not.toContain("\n");
      expect(line).toMatch(/^[A-Z]/);
      expect(line).toMatch(/evidence on disk is untouched/);
      expect(line).toMatch(/importing the same files again is safe: an import is idempotent\.$/);
      expect(line).not.toContain("..");
      // The caller names the retry command; this line names none, and quotes no content.
      expect(line).not.toMatch(/assay import|`|\bbun\b|npm|run /);
      expect(line).not.toContain(SECRET);
    });
  }

  test("a refused batch gives the count and kinds of problems, never their text", () => {
    const one = describeRecordingFailure(
      new ImportRejectedError([{ index: 4, code: "missing_reference", message: SECRET }]),
    );
    expect(one).toContain("(1 problem: missing_reference)");
    expect(one).not.toContain(SECRET);
    expect(one).not.toContain("record 4");
  });

  test("an error of another copy of a package is recognized by its name", () => {
    const foreign = new Error("store /data/store.sqlite is locked by another writer; nothing was written");
    foreign.name = "StoreBusyError";
    expect(describeRecordingFailure(foreign)).toContain("another writer");
  });

  test("a refused batch from another copy of the store package keeps its count and kinds", () => {
    const foreign = new Error("import refused");
    foreign.name = "ImportRejectedError";
    Object.assign(foreign, {
      issues: [
        { code: "invalid_record", message: SECRET },
        { code: "wrong_project", message: SECRET },
        { code: "invalid_record", message: SECRET },
      ],
    });
    const line = describeRecordingFailure(foreign);
    expect(line).toContain("(3 problems: invalid_record, wrong_project)");
    expect(line).not.toContain(SECRET);
  });

  test("a refused batch whose issues are missing or malformed still gives a line", () => {
    for (const issues of [undefined, null, "none", [null, 7, {}]]) {
      const foreign = Object.assign(new Error(SECRET), { name: "ImportRejectedError", issues });
      const line = describeRecordingFailure(foreign);
      expect(line).toContain("refused it as a whole");
      expect(line).not.toContain(SECRET);
      expect(line).toMatch(/idempotent\.$/);
    }
  });

  test("an error it does not know is named, not quoted", () => {
    const line = describeRecordingFailure(new TypeError(`cannot read ${SECRET}`));
    expect(line).toContain("TypeError");
    expect(line).not.toContain(SECRET);
    expect(line).toMatch(/idempotent\.$/);
  });

  test("anything thrown, even a bare value, gives a line", () => {
    for (const value of [SECRET, 42, undefined, null, { message: SECRET }, new Error(SECRET)]) {
      const line = describeRecordingFailure(value);
      expect(line).toMatch(/idempotent\.$/);
      expect(line).not.toContain(SECRET);
      expect(line).not.toContain("\n");
    }
  });

  test("a message that spans lines is one line", () => {
    const line = describeRecordingFailure(new SourceFormatError("/runs/one", "first\nsecond\n\n  third"));
    expect(line).not.toContain("\n");
    expect(line).toContain("first second third");
  });
});
