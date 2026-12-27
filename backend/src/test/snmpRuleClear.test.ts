// #34: a null match field on an SNMP routing rule clears it; a missing one is kept.
// #34: a null match field on an SNMP routing rule clears it; a missing one is kept.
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

describe("SNMP routing rule clears match fields (#34)", () => {
  async function makeRule() {
    const { cookie } = await setup();
    const policy = await request(app).post("/api/v1/policies").set("Cookie", cookie)
      .send(policyBody(`snmp ${randomUUID().slice(0, 8)}`));
    expect(policy.status).toBe(201);
    const rule = await request(app).post("/api/v1/snmp/rules").set("Cookie", cookie).send({
      priority: 100, matchCommunity: "community-a", matchAgent: "192.0.2.10", matchTrapOid: "1.3.6.1.4.1.9999",
      policyId: policy.body.id, keyField: "sourceIp",
    });
    expect(rule.status).toBe(201);
    return { cookie, id: rule.body.id as string };
  }

  it("null clears matchAgent and leaves the other two match fields", async () => {
    const { cookie, id } = await makeRule();
    const res = await request(app).put(`/api/v1/snmp/rules/${id}`).set("Cookie", cookie).send({ matchAgent: null });
    expect(res.status).toBe(200);
    expect(res.body.match_agent).toBeNull();
    expect(res.body.match_community).toBe("community-a");
    expect(res.body.match_trap_oid).toBe("1.3.6.1.4.1.9999");
  });

  it("clears each of the three match fields with null", async () => {
    const { cookie, id } = await makeRule();
    const res = await request(app).put(`/api/v1/snmp/rules/${id}`).set("Cookie", cookie)
      .send({ matchCommunity: null, matchAgent: null, matchTrapOid: null });
    expect(res.status).toBe(200);
    expect(res.body.match_community).toBeNull();
    expect(res.body.match_agent).toBeNull();
    expect(res.body.match_trap_oid).toBeNull();
  });

  it("keeps the match fields that are left out of the body", async () => {
    const { cookie, id } = await makeRule();
    const res = await request(app).put(`/api/v1/snmp/rules/${id}`).set("Cookie", cookie).send({ priority: 5 });
    expect(res.status).toBe(200);
    expect(res.body.priority).toBe(5);
    expect(res.body.match_agent).toBe("192.0.2.10");
    expect(res.body.match_community).toBe("community-a");
    expect(res.body.match_trap_oid).toBe("1.3.6.1.4.1.9999");
  });

  it("sets a new value when a string is sent", async () => {
    const { cookie, id } = await makeRule();
    const res = await request(app).put(`/api/v1/snmp/rules/${id}`).set("Cookie", cookie).send({ matchAgent: "192.0.2.99" });
    expect(res.status).toBe(200);
    expect(res.body.match_agent).toBe("192.0.2.99");
  });
});
