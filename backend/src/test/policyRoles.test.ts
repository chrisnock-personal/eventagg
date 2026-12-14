import { describe, it, expect } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import app from "../app";
import { queryOne, runWithOrgContext } from "../db/pool";
import { createTestOrg, createTestUser, loginAs, TEST_PASSWORD } from "./helpers";

// Issue #20: a viewer is read-only. Only editor, admin (and superadmin, for
// global policies) may create, change, toggle or delete a policy.

const policyBody = (name: string) => ({
  name,
  domain: "test.*",
  keyField: "orderId",
  cradleField: "eventType",
  cradleValue: "order.created",
  graveField: "eventType",
  graveValue: "order.delivered",
});

async function orgWithPolicy() {
  const org = await createTestOrg();
  const admin = await createTestUser(org.id, "admin");
  const adminCookie = await loginAs(app, admin.username, TEST_PASSWORD);
  const created = await request(app).post("/api/v1/policies").set("Cookie", adminCookie)
    .send({ ...policyBody(`Roles ${randomUUID().slice(0, 8)}`), timeoutMs: 3_600_000 });
  expect(created.status).toBe(201);
  return { org, policyId: created.body.id as string };
}

async function readPolicy(orgId: string, id: string) {
  return runWithOrgContext({ orgId, bypass: true }, () =>
    queryOne<{ name: string; is_active: boolean; key_field: string; timeout_ms: string | null }>(
      `SELECT name, is_active, key_field, timeout_ms FROM policies WHERE id = $1`, [id]));
}

describe("policy write routes need editor or admin (#20)", () => {
  it("lets a viewer read policies", async () => {
    const { org, policyId } = await orgWithPolicy();
    const viewer = await createTestUser(org.id, "viewer");
    const cookie = await loginAs(app, viewer.username, TEST_PASSWORD);

    expect((await request(app).get("/api/v1/policies").set("Cookie", cookie)).status).toBe(200);
    expect((await request(app).get(`/api/v1/policies/${policyId}`).set("Cookie", cookie)).status).toBe(200);
  });

  it("refuses a viewer creating a policy", async () => {
    const org = await createTestOrg();
    const viewer = await createTestUser(org.id, "viewer");
    const cookie = await loginAs(app, viewer.username, TEST_PASSWORD);
    const name = `Viewer made ${randomUUID().slice(0, 8)}`;

    const res = await request(app).post("/api/v1/policies").set("Cookie", cookie).send(policyBody(name));
    expect(res.status).toBe(403);
    const row = await runWithOrgContext({ orgId: org.id, bypass: true }, () =>
      queryOne(`SELECT id FROM policies WHERE name = $1`, [name]));
    expect(row).toBeNull();
  });

  it("refuses a viewer changing a policy's key field or timeout", async () => {
    const { org, policyId } = await orgWithPolicy();
    const viewer = await createTestUser(org.id, "viewer");
    const cookie = await loginAs(app, viewer.username, TEST_PASSWORD);
    const before = await readPolicy(org.id, policyId);

    const res = await request(app).put(`/api/v1/policies/${policyId}`).set("Cookie", cookie)
      .send({ keyField: "somethingElse", timeoutMs: 1 });
    expect(res.status).toBe(403);
    expect(await readPolicy(org.id, policyId)).toEqual(before);
  });

  it("refuses a viewer deactivating a policy", async () => {
    const { org, policyId } = await orgWithPolicy();
    const viewer = await createTestUser(org.id, "viewer");
    const cookie = await loginAs(app, viewer.username, TEST_PASSWORD);

    const res = await request(app).patch(`/api/v1/policies/${policyId}/toggle`).set("Cookie", cookie)
      .send({ active: false });
    expect(res.status).toBe(403);
    expect((await readPolicy(org.id, policyId))?.is_active).toBe(true);
  });

  it("refuses a viewer deleting a policy", async () => {
    const { org, policyId } = await orgWithPolicy();
    const viewer = await createTestUser(org.id, "viewer");
    const cookie = await loginAs(app, viewer.username, TEST_PASSWORD);

    const res = await request(app).delete(`/api/v1/policies/${policyId}`).set("Cookie", cookie);
    expect(res.status).toBe(403);
    expect((await readPolicy(org.id, policyId))?.is_active).toBe(true);
  });

  it("still lets an editor create, change, toggle and delete a policy", async () => {
    const { org, policyId } = await orgWithPolicy();
    const editor = await createTestUser(org.id, "editor");
    const cookie = await loginAs(app, editor.username, TEST_PASSWORD);

    const created = await request(app).post("/api/v1/policies").set("Cookie", cookie)
      .send(policyBody(`Editor made ${randomUUID().slice(0, 8)}`));
    expect(created.status).toBe(201);
    expect((await request(app).put(`/api/v1/policies/${policyId}`).set("Cookie", cookie)
      .send({ description: "edited by an editor" })).status).toBe(200);
    expect((await request(app).patch(`/api/v1/policies/${policyId}/toggle`).set("Cookie", cookie)
      .send({ active: false })).status).toBe(200);
    expect((await request(app).delete(`/api/v1/policies/${created.body.id}`).set("Cookie", cookie)).status)
      .toBe(204);
  });
});
