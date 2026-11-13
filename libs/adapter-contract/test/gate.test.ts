import { describe, expect, test } from "bun:test";
import { evaluateDispatch } from "../src/index";
import type { DispatchRequest } from "../src/index";

const allowed = { allowed: true } as const;

const local = (rest: Partial<DispatchRequest> = {}): DispatchRequest => ({
  operation: "rescore of run-1",
  permission: allowed,
  destination: { kind: "local" },
  canSpend: false,
  ...rest,
});

describe("dispatch gate", () => {
  test("a local deterministic operation passes with permission alone", () => {
    expect(evaluateDispatch(local())).toEqual({ allowed: true });
  });

  test("permission is always required, and its reason is passed on", () => {
    const decision = evaluateDispatch(
      local({ permission: { allowed: false, reason: "the protocol forbids repeated judgment" } }),
    );
    expect(decision.allowed).toBe(false);
    if (decision.allowed) return;
    expect(decision.refusals).toHaveLength(1);
    expect(decision.refusals[0]?.check).toBe("permission");
    expect(decision.refusals[0]?.reason).toContain("the protocol forbids repeated judgment");
  });

  test("transmission to a hosted destination needs that destination's opt-in", () => {
    const refused = evaluateDispatch(
      local({ destination: { kind: "hosted", name: "vendor-x", optedIn: false } }),
    );
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) {
      expect(refused.refusals.map((r) => r.check)).toEqual(["destination_opt_in"]);
      expect(refused.refusals[0]?.reason).toContain("vendor-x");
    }
    expect(
      evaluateDispatch(local({ destination: { kind: "hosted", name: "vendor-x", optedIn: true } })),
    ).toEqual({ allowed: true });
  });

  test("an operation that can spend needs explicit authorization and a supported project control", () => {
    const spending = (spend?: DispatchRequest["spend"]) =>
      evaluateDispatch(local({ operation: "model judge", canSpend: true, ...(spend ? { spend } : {}) }));

    const none = spending();
    expect(none.allowed).toBe(false);
    if (!none.allowed)
      expect(none.refusals.map((r) => r.check)).toEqual(["spend_authorization", "spend_control"]);

    const unauthorized = spending({ authorized: false, projectControl: "supported" });
    if (unauthorized.allowed) throw new Error("expected a refusal");
    expect(unauthorized.refusals.map((r) => r.check)).toEqual(["spend_authorization"]);
    expect(unauthorized.refusals[0]?.reason).toContain("model judge");

    const uncapped = spending({ authorized: true, projectControl: "unsupported" });
    if (uncapped.allowed) throw new Error("expected a refusal");
    expect(uncapped.refusals.map((r) => r.check)).toEqual(["spend_control"]);

    expect(spending({ authorized: true, projectControl: "supported" })).toEqual({ allowed: true });
  });

  test("an unauthorized paid, hosted dispatch is refused for every reason that applies", () => {
    const decision = evaluateDispatch({
      operation: "model judge",
      permission: { allowed: false, reason: "project is access-restricted" },
      destination: { kind: "hosted", name: "vendor-x", optedIn: false },
      canSpend: true,
      spend: { authorized: false, projectControl: "unsupported" },
    });
    if (decision.allowed) throw new Error("expected a refusal");
    expect(decision.refusals.map((r) => r.check)).toEqual([
      "permission",
      "destination_opt_in",
      "spend_authorization",
      "spend_control",
    ]);
    expect(decision.refusals.every((r) => r.reason.length > 0)).toBe(true);
  });

  test("spend authorization is not needed by an operation that cannot spend", () => {
    expect(evaluateDispatch(local({ spend: { authorized: false, projectControl: "unsupported" } }))).toEqual({
      allowed: true,
    });
  });
});
