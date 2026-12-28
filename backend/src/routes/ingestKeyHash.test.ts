import { describe, it, expect } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import app from "../app";
import { queryOne } from "../db/pool";
import { createTestOrg, createTestUser, loginAs, TEST_PASSWORD } from "../test/helpers";
import { hashIngestKey } from "../services/ingestKey";

describe("hashed ingest keys", () => {
  it("stores only the hash of a new org's key", async () => {
    const org = await createTestOrg();
    const row = await queryOne<{ ingest_api_key: string | null; ingest_api_key_hash: string }>(
      `SELECT ingest_api_key, ingest_api_key_hash FROM organisations WHERE id = $1`, [org.id]
    );
    expect(row?.ingest_api_key).toBeNull();
    expect(row?.ingest_api_key_hash).toBe(hashIngestKey(org.ingestApiKey));
  });

  it("still authenticates an ingest with the key, and rejects a wrong key", async () => {
    const org = await createTestOrg();
    const admin = await createTestUser(org.id, "admin");
    const cookie = await loginAs(app, admin.username, TEST_PASSWORD);
    const policy = await request(app).post("/api/v1/policies").set("Cookie", cookie).send({
      name: `hash ${randomUUID().slice(0, 8)}`, domain: "test.*", keyField: "orderId",
      cradleField: "eventType", cradleValue: "order.created", graveField: "eventType", graveValue: "order.delivered",
    });
    const ok = await request(app).post("/api/v1/events/ingest").set("X-API-Key", org.ingestApiKey)
      .send({ policyId: policy.body.id, body: { eventType: "order.created", orderId: "k1" } });
    expect(ok.status).toBe(201);
    const bad = await request(app).post("/api/v1/events/ingest").set("X-API-Key", "0".repeat(48))
      .send({ policyId: policy.body.id, body: { eventType: "order.created", orderId: "k2" } });
    expect(bad.status).toBe(401);
  });

  it("returns the plaintext key on create and not on later reads", async () => {
    const su = await createTestUser(null, "superadmin");
    const cookie = await loginAs(app, su.username, TEST_PASSWORD);
    const name = `Key Create ${randomUUID().slice(0, 8)}`;
    const created = await request(app).post("/api/v1/orgs").set("Cookie", cookie).send({ name });
    expect(created.status).toBe(201);
    expect(created.body.ingestApiKey).toMatch(/^[0-9a-f]{48}$/);
    expect(created.body.hasIngestKey).toBe(true);

    const list = await request(app).get("/api/v1/orgs").set("Cookie", cookie);
    const listed = (list.body as any[]).find(o => o.id === created.body.id);
    expect(listed?.ingestApiKey).toBeNull();
    expect(listed?.hasIngestKey).toBe(true);

    const ingest = await request(app).post("/api/v1/events/ingest").set("X-API-Key", created.body.ingestApiKey)
      .send({ policyId: randomUUID(), body: {} });
    expect(ingest.status).not.toBe(401);
  });

  it("regenerating replaces the old key: the old key stops working, the new one works", async () => {
    const org = await createTestOrg();
    const su = await createTestUser(null, "superadmin");
    const cookie = await loginAs(app, su.username, TEST_PASSWORD);
    const rotated = await request(app).put(`/api/v1/orgs/${org.id}`).set("Cookie", cookie)
      .send({ regenerateKey: true });
    expect(rotated.status).toBe(200);
    const newKey = rotated.body.ingestApiKey as string;
    expect(newKey).toMatch(/^[0-9a-f]{48}$/);
    expect(newKey).not.toBe(org.ingestApiKey);

    const admin = await createTestUser(org.id, "admin");
    const adminCookie = await loginAs(app, admin.username, TEST_PASSWORD);
    const policy = await request(app).post("/api/v1/policies").set("Cookie", adminCookie).send({
      name: `rot ${randomUUID().slice(0, 8)}`, domain: "test.*", keyField: "orderId",
      cradleField: "eventType", cradleValue: "order.created", graveField: "eventType", graveValue: "order.delivered",
    });
    const oldRes = await request(app).post("/api/v1/events/ingest").set("X-API-Key", org.ingestApiKey)
      .send({ policyId: policy.body.id, body: { eventType: "order.created", orderId: "r1" } });
    expect(oldRes.status).toBe(401);
    const newRes = await request(app).post("/api/v1/events/ingest").set("X-API-Key", newKey)
      .send({ policyId: policy.body.id, body: { eventType: "order.created", orderId: "r2" } });
    expect(newRes.status).toBe(201);
  });
});
