export interface Io {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** The environment the command reads (`ASSAY_CONFIG`, `ASSAY_STORE`, `XDG_DATA_HOME`, `HOME`). */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly now: () => Date;
}
