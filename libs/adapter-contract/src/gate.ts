// The dispatch gate: a pure check that runs before Assay asks an adapter to do anything beyond
// reading saved files. Nothing is dispatched in this version; the gate exists so that the first
// operation that can spend or transmit has a single, tested place to be refused. Each refusal states
// its reason, and all applicable refusals are reported together.

/** Whether the project's protocol and access rules allow the operation. The gate cannot assume yes. */
export type Permission = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/** Where an operation sends evidence. */
export type Destination =
  { readonly kind: "local" } | { readonly kind: "hosted"; readonly name: string; readonly optedIn: boolean };

export interface SpendDispatch {
  /** The user explicitly authorized spending for this dispatch. */
  readonly authorized: boolean;
  /**
   * Whether the project's own spend control (for example a cost cap) exists and the adapter can honor
   * it. Assay never runs a spending operation uncapped on the strength of authorization alone.
   */
  readonly projectControl: "supported" | "unsupported";
}

export interface DispatchRequest {
  /** What is being dispatched, for the refusal messages. */
  readonly operation: string;
  /** Protocol and access permission, from the project and the store. Always checked. */
  readonly permission: Permission;
  /** Where evidence would go. Checked for opt-in only when hosted. */
  readonly destination: Destination;
  /** Whether the operation can spend money, from the adapter's declaration. */
  readonly canSpend: boolean;
  /** Spend authorization and control. Read only when `canSpend` is true; absent counts as neither. */
  readonly spend?: SpendDispatch;
}

export type RefusalCheck = "permission" | "destination_opt_in" | "spend_authorization" | "spend_control";

export interface Refusal {
  readonly check: RefusalCheck;
  readonly reason: string;
}

export type DispatchDecision =
  { readonly allowed: true } | { readonly allowed: false; readonly refusals: readonly Refusal[] };

/**
 * Decides whether an operation may be dispatched.
 *
 * - Permission is always required.
 * - A hosted destination additionally needs that destination's per-project opt-in; a local one needs
 *   none.
 * - An operation that can spend additionally needs explicit authorization and a supported project
 *   spend control; one that cannot spend needs neither.
 *
 * A local deterministic operation therefore passes with permission alone.
 */
export function evaluateDispatch(request: DispatchRequest): DispatchDecision {
  const refusals: Refusal[] = [];
  const { operation } = request;

  if (!request.permission.allowed) {
    refusals.push({
      check: "permission",
      reason: `${operation} is not permitted: ${request.permission.reason}`,
    });
  }

  if (request.destination.kind === "hosted" && !request.destination.optedIn) {
    refusals.push({
      check: "destination_opt_in",
      reason: `${operation} would send evidence to hosted destination ${JSON.stringify(request.destination.name)}, which this project has not enabled`,
    });
  }

  if (request.canSpend) {
    if (request.spend?.authorized !== true) {
      refusals.push({
        check: "spend_authorization",
        reason: `${operation} can spend money and was not explicitly authorized to`,
      });
    }
    if (request.spend?.projectControl !== "supported") {
      refusals.push({
        check: "spend_control",
        reason: `${operation} can spend money but the project's spend control is not supported by the adapter, so it cannot be run capped`,
      });
    }
  }

  return refusals.length === 0 ? { allowed: true } : { allowed: false, refusals };
}
