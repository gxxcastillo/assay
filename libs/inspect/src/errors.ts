/** No run matches what was asked for. */
export class RunNotFoundError extends Error {
  constructor(what: string) {
    super(`no run matches ${what}`);
    this.name = "RunNotFoundError";
  }
}

/** The run has no arm of that name. */
export class UnknownArmError extends Error {
  readonly armId: string;
  readonly known: readonly string[];

  constructor(armId: string, known: readonly string[]) {
    super(
      known.length === 0
        ? `this run has no arms, so ${JSON.stringify(armId)} cannot be selected`
        : `this run has no arm ${JSON.stringify(armId)}; its arms are ${known.map((a) => JSON.stringify(a)).join(", ")}`,
    );
    this.name = "UnknownArmError";
    this.armId = armId;
    this.known = known;
  }
}

/** Nothing the project holds matches what was asked for. */
export class SubjectNotFoundError extends Error {
  constructor(text: string, accepted = "a run id or key, or a run or assessment record id") {
    super(`nothing matches ${JSON.stringify(text)}: give ${accepted}`);
    this.name = "SubjectNotFoundError";
  }
}

/** More than one thing matches; the candidates are named so the caller can be exact. */
export class AmbiguousSubjectError extends Error {
  readonly candidates: readonly string[];

  constructor(text: string, candidates: readonly string[]) {
    super(`${JSON.stringify(text)} matches more than one thing: ${candidates.join(", ")}`);
    this.name = "AmbiguousSubjectError";
    this.candidates = candidates;
  }
}
