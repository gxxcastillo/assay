import type { DestinationOptIn, Restriction, Store } from "@assay/store";

/**
 * The data controls a project has set, for `show` to state. Unlike the evidence reports it is not
 * refused while the project is restricted: the restriction and the opt-ins are the project's own
 * state, not evidence, and a refusal is clearer for stating them.
 */
export interface ProjectControls {
  readonly project: string;
  /** The access restriction, or null when evidence can be read and exported. */
  readonly restriction: Restriction | null;
  /**
   * The hosted destinations the user enabled for this project. Empty is the default: no evidence goes
   * to a hosted destination unless it is listed here.
   */
  readonly hostedDestinations: readonly DestinationOptIn[];
  /** Where Assay keeps its own captured copies of artifact bytes, the only place a deletion removes from; null while there is no store. */
  readonly copyArea: string | null;
}

export function projectControls(store: Store): ProjectControls {
  return {
    project: store.project,
    restriction: store.restriction() ?? null,
    hostedDestinations: store.destinations(),
    copyArea: store.copyArea,
  };
}

/** The controls of a project that has no store yet: nothing restricted, nothing enabled, which is the default. */
export const emptyControls = (project: string): ProjectControls => ({
  project,
  restriction: null,
  hostedDestinations: [],
  copyArea: null,
});
