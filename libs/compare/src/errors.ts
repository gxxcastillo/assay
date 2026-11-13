/** A side of the comparison names a record id that is not a stored assessment version. */
export class AssessmentNotFoundError extends Error {
  readonly id: string;

  constructor(id: string, found: string | null) {
    super(
      found === null
        ? `no assessment ${JSON.stringify(id)} is stored: name each side by an assessment record id (assessment:sha256:...)`
        : `${JSON.stringify(id)} is a ${found} record, not an assessment: name each side by an assessment record id`,
    );
    this.name = "AssessmentNotFoundError";
    this.id = id;
  }
}

/** The selection names a record the comparison does not read, so it would have changed nothing. */
export class SelectionNotReadError extends Error {
  /** The logical identities selected that no side of the comparison reads. */
  readonly identities: readonly string[];

  constructor(identities: readonly string[]) {
    super(
      `the selection names ${identities.length} record(s) the comparison does not read: ${identities.join(", ")}. A selection picks a stored version of a run or of an observation of the compared assessments; an evaluation is read at the version its assessment names`,
    );
    this.name = "SelectionNotReadError";
    this.identities = [...identities];
  }
}
