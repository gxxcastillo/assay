import { evaluateDispatch } from "@assay/adapter-contract";
import type { AssessDeclaration, Destination, DispatchDecision, Permission } from "@assay/adapter-contract";
import type { AccessDecision } from "@assay/store";
import { DispatchRefusedError } from "./errors";
import type { PermissionDenial } from "./errors";
import type { ProtocolStatement } from "./protocol";
import { protocolPermission } from "./protocol";

// Feeding the shared dispatch gate and turning its refusal into an error. The gate is the pure
// `evaluateDispatch` of the adapter contract; what is project- and store-specific is assembled here.

export interface GateInput {
  readonly operation: string;
  readonly declaration: AssessDeclaration;
  readonly access: AccessDecision;
  /** What the evidence says about repeated judgment; empty when it was not read (a restricted store). */
  readonly protocol: readonly ProtocolStatement[];
  readonly spend: { readonly authorized: boolean } | undefined;
  readonly optedInDestinations: readonly string[];
}

/** The destination the operation sends evidence to, with the project's opt-in for it. */
export function destinationOf(declaration: AssessDeclaration, optedIn: readonly string[]): Destination {
  const declared = declaration.destination;
  if (declared === undefined || declared.kind === "local") return { kind: "local" };
  return { kind: "hosted", name: declared.name, optedIn: optedIn.includes(declared.name) };
}

/** Runs the gate. Returns the destination it judged when it allows; throws every reason when it does not. */
export function dispatchGate(input: GateInput): { destination: Destination } {
  const { access, declaration } = input;
  const reasons: string[] = [];
  if (!access.allowed) reasons.push(`the project is access-restricted: ${access.reason}`);
  if (input.protocol.length > 0) {
    const permission = protocolPermission(input.protocol);
    if (!permission.allowed) reasons.push(permission.reason);
  }
  const permission: Permission =
    reasons.length === 0 ? { allowed: true } : { allowed: false, reason: reasons.join("; ") };
  const destination = destinationOf(declaration, input.optedInDestinations);

  const decision: DispatchDecision = evaluateDispatch({
    operation: input.operation,
    permission,
    destination,
    canSpend: declaration.canSpend,
    spend: {
      authorized: input.spend?.authorized === true,
      projectControl: declaration.spendControl === "supported" ? "supported" : "unsupported",
    },
  });
  if (decision.allowed) return { destination };

  const denial: PermissionDenial = {
    ...(access.allowed ? {} : { restriction: access }),
    protocol: input.protocol,
  };
  throw new DispatchRefusedError(input.operation, decision.refusals, denial);
}
