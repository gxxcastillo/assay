// Exit codes, one per kind of refusal, so a script can tell them apart. 0 is success.

export const EXIT = {
  /** Something unexpected went wrong. */
  internal: 1,
  /** The command line is wrong: unknown command or option, missing argument. */
  usage: 2,
  /** The project configuration is missing, unreadable, or invalid. */
  config: 3,
  /** The adapter module cannot be loaded, is invalid, or declares an incompatible contract version. */
  adapter: 4,
  /** The source cannot be read: an unsupported source version, or a malformed source. */
  source: 5,
  /** The project is access-restricted and the command would show evidence. */
  restricted: 6,
  /** The store cannot be used: unsupported version, not a store, busy, wrong project, unusable location. */
  store: 7,
  /** What was asked for is not there: an unknown run, assessment, arm, or source. */
  notFound: 8,
  /** An import finished and stored everything, but some records conflict with earlier evidence. */
  conflicts: 9,
  /** The operation was refused, and nothing was run or stored: the project's rules, the evidence, or the adapter say no. */
  refused: 10,
  /** A delegated run was interrupted or failed. What the runner captured is stored where the adapter's capture allows; the report says what. */
  incomplete: 11,
  /** A second interrupt ended a delegated run without waiting for the runner; the conventional code for ^C. */
  interrupted: 130,
} as const;

/** A failure with a message for the person and the exit code that goes with it. */
export class CliError extends Error {
  readonly code: number;
  readonly hint: string | undefined;
  /** Structured facts that go beside the message in `--json` (for example the usage that was incurred). */
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: number,
    message: string,
    hint?: string,
    options?: ErrorOptions & { readonly details?: Readonly<Record<string, unknown>> },
  ) {
    super(message, options);
    this.name = "CliError";
    this.code = code;
    this.hint = hint;
    this.details = options?.details;
  }
}

/**
 * The error as `--json` prints it: the code, message and hint every error has, then its details.
 * Details sit beside those three and can never replace one of them.
 */
export function errorEnvelope(error: CliError): { readonly error: Record<string, unknown> } {
  const { code: _code, message: _message, hint: _hint, ...details } = error.details ?? {};
  return { error: { code: error.code, message: error.message, hint: error.hint ?? null, ...details } };
}
