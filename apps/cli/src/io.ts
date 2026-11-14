export interface Io {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The environment the command reads (`ASSAY_CONFIG`, `ASSAY_STORE`, `XDG_DATA_HOME`, `HOME`). */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly now: () => Date;
  /**
   * The process's interrupt (^C) and exit, for a command that has to answer an interrupt itself.
   * Absent means the real process's (`SIGINT`, `process.exit`); a test supplies its own.
   */
  readonly signals?: {
    /** Calls `handler` at each interrupt; returns what stops it. */
    readonly subscribe: (handler: () => void) => () => void;
    readonly exit: (code: number) => void;
  };
}
