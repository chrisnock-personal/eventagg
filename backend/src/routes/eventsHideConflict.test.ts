import { describe, it, expect } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import app from "../app";
import { queryOne, query, runWithOrgContext } from "../db/pool";
import { applyPolicyTimeout } from "../services/policyService";
import { createTestOrg, createTestUser, loginAs, TEST_PASSWORD } from "../test/helpers";

const policyBody = (name: string, timeoutMs?: number) => ({
  name,
  domain: "test.*",
  keyField: "orderId",
  cradleField: "eventType",
  cradleValue: "order.created",
  graveField: "eventType",
  graveValue: "order.delivered",
  ...(timeoutMs ? { timeoutMs } : {}),
});

async function setup(timeoutMs?: number) {
  const org = await createTestOrg();
  const admin = await createTestUser(org.id, "admin");
  const adminCookie = await loginAs(app, admin.username, TEST_PASSWORD);
  const policy = await request(app).post("/api/v1/policies").set("Cookie", adminCookie)
    .send(policyBody(`hide conflict ${randomUUID().slice(0, 8)}`, timeoutMs));
  expect(policy.status).toBe(201);
  const orderId = randomUUID();
  const ingest = (eventType: string) => request(app).post("/api/v1/events/ingest")
    .set("X-API-Key", org.ingestApiKey)
    .send({ policyId: policy.body.id, body: { eventType, orderId } });
  const first = await ingest("order.created");
  expect(first.status).toBe(201);
  const editor = await createTestUser(org.id, "editor");
  const cookie = await loginAs(app, editor.username, TEST_PASSWORD);
  return { org, cookie, policyId: policy.body.id as string, orderId, ingest, groupId: first.body.groupId as string };
}

describe("hidden groups stay hidden", () => {
  it("a new event with the same key opens a new visible group, not the hidden one", async () => {
    const { cookie, groupId, ingest } = await setup();
    await request(app).delete(`/api/v1/events/${groupId}`).set("Cookie", cookie);

    const next = await ingest("order.created");
    expect(next.status).toBe(201);
    expect(next.body.groupId).not.toBe(groupId);

    const list = await request(app).get("/api/v1/events").set("Cookie", cookie);
    const ids = list.body.data.map((e: any) => e.id);
    expect(ids).toContain(next.body.groupId);
    expect(ids).not.toContain(groupId);
  });

  it("restore returns 409 when a newer visible group with the same key is open", async () => {
    const { cookie, groupId, ingest } = await setup();
    await request(app).delete(`/api/v1/events/${groupId}`).set("Cookie", cookie);
    await ingest("order.created");

    const restore = await request(app).post(`/api/v1/events/${groupId}/restore`).set("Cookie", cookie);
    expect(restore.status).toBe(409);
  });

  it("restore brings back a hidden group when no conflicting open group exists", async () => {
    const { cookie, groupId } = await setup();
    await request(app).delete(`/api/v1/events/${groupId}`).set("Cookie", cookie);
    const restore = await request(app).post(`/api/v1/events/${groupId}/restore`).set("Cookie", cookie);
    expect(restore.status).toBe(204);
  });

  it("a hidden group that times out keeps its hidden flag in completed_events", async () => {
    const { org, cookie, policyId, groupId } = await setup(1000);
    await request(app).delete(`/api/v1/events/${groupId}`).set("Cookie", cookie);

    await runWithOrgContext({ orgId: null, bypass: true }, () =>
      query(`UPDATE raw_events SET received_at = NOW() - INTERVAL '1 hour' WHERE in_progress_id = $1`, [groupId])
    );
    const closed = await runWithOrgContext({ orgId: org.id }, () => applyPolicyTimeout(org.id, policyId));
    expect(closed).toBe(1);

    const row = await runWithOrgContext({ orgId: null, bypass: true }, () =>
      queryOne<{ status: string; deleted_at: string | null }>(
        `SELECT status, deleted_at FROM completed_events WHERE policy_id = $1 AND org_id = $2
         ORDER BY ended_at DESC LIMIT 1`, [policyId, org.id])
    );
    expect(row?.status).toBe("timed_out");
    expect(row?.deleted_at).toBeTruthy();

    const list = await request(app).get("/api/v1/events").set("Cookie", cookie);
    expect(list.body.data.map((e: any) => e.status)).not.toContain("timed_out");
  });
});
