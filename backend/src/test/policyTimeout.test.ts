// #32: a policy timeout comes back as a number, so Save and import keep it.
import { describe, it, expect } from "vitest";
import { randomUUID } from "crypto";
import request from "supertest";
import app from "../app";
import { createTestOrg, createTestUser, loginAs, TEST_PASSWORD } from "./helpers";

async function setup() {
  const org = await createTestOrg();
  const admin = await createTestUser(org.id, "admin");
  const cookie = await loginAs(app, admin.username, TEST_PASSWORD);
  return { org, cookie };
}

function policyBody(name: string) {
  return {
    name, domain: "test.*", keyField: "orderId",
    cradleField: "eventType", cradleValue: "order.created",
    graveField: "eventType", graveValue: "order.done",
  };
}

async function setup() {
  const org = await createTestOrg();
  const admin = await createTestUser(org.id, "admin");
  const cookie = await loginAs(app, admin.username, TEST_PASSWORD);
  return { org, cookie };
}

function policyBody(name: string) {
  return {
    name, domain: "test.*", keyField: "orderId",
    cradleField: "eventType", cradleValue: "order.created",
    graveField: "eventType", graveValue: "order.done",
  };
}

describe("policy timeout round trip (#32)", () => {
  it("returns timeoutMs as a number and accepts it back on Save", async () => {
    const { cookie } = await setup();
    const created = await request(app).post("/api/v1/policies").set("Cookie", cookie)
      .send({ ...policyBody(`timeout ${randomUUID().slice(0, 8)}`), timeoutMs: 60000 });
    expect(created.status).toBe(201);
    expect(created.body.timeoutMs).toBe(60000);

    const saved = await request(app).put(`/api/v1/policies/${created.body.id}`).set("Cookie", cookie)
      .send({ ...created.body, description: "changed only the description" });
    expect(saved.status).toBe(200);
    expect(saved.body.timeoutMs).toBe(60000);
    expect(saved.body.description).toBe("changed only the description");
  });

  it("exports the timeout as a number and imports it again", async () => {
    const { cookie } = await setup();
    const name = `export ${randomUUID().slice(0, 8)}`;
    const created = await request(app).post("/api/v1/policies").set("Cookie", cookie)
      .send({ ...policyBody(name), timeoutMs: 60000 });
    expect(created.status).toBe(201);

    const exported = await request(app).get("/api/v1/admin/export/policies").set("Cookie", cookie);
    expect(exported.status).toBe(200);
    const mine = exported.body.policies.find((p: { name: string }) => p.name === name);
    expect(mine.timeout_ms).toBe(60000);

    const imported = await request(app).post("/api/v1/admin/import/policies").set("Cookie", cookie)
      .send(exported.body);
    expect(imported.status).toBe(200);
    expect(imported.body.errors).toEqual([]);
  });

  it("still imports an older export file where the timeout is text", async () => {
    const { cookie } = await setup();
    const res = await request(app).post("/api/v1/admin/import/policies").set("Cookie", cookie).send({
      version: "1.0",
      policies: [{
        name: `old file ${randomUUID().slice(0, 8)}`, domain: "test.*", key_field: "orderId",
        cradle_field: "eventType", cradle_value: "order.created", grave_field: "eventType", grave_value: "order.done",
        timeout_ms: "60000", description: null,
      }],
    });
    expect(res.status).toBe(200);
    expect(res.body.errors).toEqual([]);
    expect(res.body.imported).toBe(1);
  });
});

