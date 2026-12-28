import { describe, it, expect } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import app from "../app";
import { queryOne } from "../db/pool";
import { runWithOrgContext } from "../db/pool";
import { createTestOrg, createTestUser, loginAs, TEST_PASSWORD } from "../test/helpers";

const policyBody = (name: string) => ({
  name,
  domain: "test.*",
  keyField: "orderId",
  cradleField: "eventType",
  cradleValue: "order.created",
  graveField: "eventType",
  graveValue: "order.delivered",
});

async function setup(role: "editor" | "viewer") {
  const org = await createTestOrg();
  const admin = await createTestUser(org.id, "admin");
  const adminCookie = await loginAs(app, admin.username, TEST_PASSWORD);
  const policy = await request(app).post("/api/v1/policies").set("Cookie", adminCookie)
    .send(policyBody(`soft delete ${randomUUID().slice(0, 8)}`));
  expect(policy.status).toBe(201);
  const ingest = await request(app).post("/api/v1/events/ingest").set("X-API-Key", org.ingestApiKey)
    .send({ policyId: policy.body.id, body: { eventType: "order.created", orderId: randomUUID() } });
  expect(ingest.status).toBe(201);
  const user = await createTestUser(org.id, role);
  const cookie = await loginAs(app, user.username, TEST_PASSWORD);
  return { org, cookie, adminCookie, groupId: ingest.body.groupId as string };
}

describe("soft delete of event groups", () => {
  it("hides a deleted group from detail and list but keeps the row", async () => {
    const { cookie, groupId } = await setup("editor");

    const del = await request(app).delete(`/api/v1/events/${groupId}`).set("Cookie", cookie);
    expect(del.status).toBe(204);

    const detail = await request(app).get(`/api/v1/events/${groupId}`).set("Cookie", cookie);
    expect(detail.status).toBe(404);
    const list = await request(app).get("/api/v1/events").set("Cookie", cookie);
    expect(list.body.data.map((e: any) => e.id)).not.toContain(groupId);

    const row = await queryOne<{ deleted_at: string | null }>(
      `SELECT deleted_at FROM in_progress_events WHERE id = $1
       UNION ALL SELECT deleted_at FROM completed_events WHERE id = $1`, [groupId]
    );
    expect(row?.deleted_at).toBeTruthy();
  });

  it("returns 404 when deleting a group that is already hidden", async () => {
    const { cookie, groupId } = await setup("editor");
    await request(app).delete(`/api/v1/events/${groupId}`).set("Cookie", cookie);
    const again = await request(app).delete(`/api/v1/events/${groupId}`).set("Cookie", cookie);
    expect(again.status).toBe(404);
  });

  it("restores a hidden group for an editor", async () => {
    const { cookie, groupId } = await setup("editor");
    await request(app).delete(`/api/v1/events/${groupId}`).set("Cookie", cookie);

    const restore = await request(app).post(`/api/v1/events/${groupId}/restore`).set("Cookie", cookie);
    expect(restore.status).toBe(204);

    const detail = await request(app).get(`/api/v1/events/${groupId}`).set("Cookie", cookie);
    expect(detail.status).toBe(200);
  });

  it("returns 404 when restoring a group that is not hidden", async () => {
    const { cookie, groupId } = await setup("editor");
    const res = await request(app).post(`/api/v1/events/${groupId}/restore`).set("Cookie", cookie);
    expect(res.status).toBe(404);
  });

  it("refuses a viewer on restore with 403", async () => {
    const { cookie, groupId } = await setup("viewer");
    const res = await request(app).post(`/api/v1/events/${groupId}/restore`).set("Cookie", cookie);
    expect(res.status).toBe(403);
  });

  it("writes an audit entry for delete and restore", async () => {
    const { org, cookie, groupId } = await setup("editor");
    await request(app).delete(`/api/v1/events/${groupId}`).set("Cookie", cookie);
    await request(app).post(`/api/v1/events/${groupId}/restore`).set("Cookie", cookie);
    // audit() is fire-and-forget; give the insert a moment to land
    await new Promise(r => setTimeout(r, 200));
    // Read as a fixture (bypass), the same way the helpers do, so row-level security does not hide rows.
    const rows = await runWithOrgContext({ orgId: null, bypass: true }, () => queryOne<{ n: string }>(
      `SELECT COUNT(*)::TEXT AS n FROM audit_log
       WHERE org_id = $1 AND entity_id = $2 AND action IN ('event.group_deleted','event.group_restored')`,
      [org.id, groupId]
    ));
    expect(Number(rows?.n)).toBe(2);
  });
});
