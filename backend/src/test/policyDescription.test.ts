import { describe, it, expect } from "vitest";
import { createPolicy, updatePolicy } from "../services/policyService";
import { runWithOrgContext } from "../db/pool";
import { createTestOrg } from "./helpers";

// Clearing a policy's description must clear it, not keep the old text (#33).
// An absent key keeps the description; null clears it.
const base = {
  name: "desc-test",
  domain: "test.*",
  keyField: "orderId",
  cradleField: "eventType",
  cradleValue: "order.created",
  graveField: "eventType",
  graveValue: "order.delivered",
};

describe("policy description on update (#33)", () => {
  it("clears the description when it is sent as null", async () => {
    const org = await createTestOrg();
    const ctx = { orgId: org.id, bypass: false };
    await runWithOrgContext(ctx, async () => {
      const p = await createPolicy(org.id, { ...base, description: "old text" });
      const updated = await updatePolicy(org.id, p.id, { description: null });
      expect(updated?.description ?? null).toBeNull();
    });
  });

  it("keeps the description when the key is absent", async () => {
    const org = await createTestOrg();
    await runWithOrgContext({ orgId: org.id, bypass: false }, async () => {
      const p = await createPolicy(org.id, { ...base, description: "keep me" });
      const updated = await updatePolicy(org.id, p.id, { name: "renamed" });
      expect(updated?.name).toBe("renamed");
      expect(updated?.description).toBe("keep me");
    });
  });

  it("replaces the description with new text", async () => {
    const org = await createTestOrg();
    await runWithOrgContext({ orgId: org.id, bypass: false }, async () => {
      const p = await createPolicy(org.id, { ...base, description: "first" });
      const updated = await updatePolicy(org.id, p.id, { description: "second" });
      expect(updated?.description).toBe("second");
    });
  });
});
