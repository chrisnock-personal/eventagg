import { describe, it, expect } from "vitest";
import request from "supertest";
import app from "../app";
import { createTestOrg, createTestUser, loginAs, TEST_PASSWORD } from "./helpers";

// A webhook needs a name, an http(s) URL and at least one event it can receive (#35).
const good = { name: "Pager", url: "https://example.test/hook", events: ["group_completed"] };

async function adminCookie() {
  const org = await createTestOrg();
  const admin = await createTestUser(org.id, "admin");
  return loginAs(app, admin.username, TEST_PASSWORD);
}

describe("webhook validation (#35)", () => {
  it("refuses a create with a URL that is not http(s)", async () => {
    const cookie = await adminCookie();
    const res = await request(app).post("/api/v1/webhooks").set("Cookie", cookie)
      .send({ ...good, url: "not a url" });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/http/);
  });

  it("refuses a create with an empty name", async () => {
    const cookie = await adminCookie();
    const res = await request(app).post("/api/v1/webhooks").set("Cookie", cookie)
      .send({ ...good, name: "   " });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/name/);
  });

  it("refuses a create with no events", async () => {
    const cookie = await adminCookie();
    const res = await request(app).post("/api/v1/webhooks").set("Cookie", cookie)
      .send({ ...good, events: [] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/at least one event/);
  });

  it("refuses an event name the app never sends", async () => {
    const cookie = await adminCookie();
    const res = await request(app).post("/api/v1/webhooks").set("Cookie", cookie)
      .send({ ...good, events: ["group.completed"] });
    expect(res.status).toBe(400);
  });

  it("accepts a valid create", async () => {
    const cookie = await adminCookie();
    const res = await request(app).post("/api/v1/webhooks").set("Cookie", cookie).send(good);
    expect(res.status).toBe(201);
    expect(res.body.events).toEqual(["group_completed"]);
  });

  it("refuses an update that empties the name and URL", async () => {
    const cookie = await adminCookie();
    const created = await request(app).post("/api/v1/webhooks").set("Cookie", cookie).send(good);
    const res = await request(app).put(`/api/v1/webhooks/${created.body.id}`).set("Cookie", cookie)
      .send({ name: "", url: "" });
    expect(res.status).toBe(400);
  });

  it("refuses an update that removes every event", async () => {
    const cookie = await adminCookie();
    const created = await request(app).post("/api/v1/webhooks").set("Cookie", cookie).send(good);
    const res = await request(app).put(`/api/v1/webhooks/${created.body.id}`).set("Cookie", cookie)
      .send({ events: [] });
    expect(res.status).toBe(400);
  });

  it("still accepts switching a webhook off", async () => {
    const cookie = await adminCookie();
    const created = await request(app).post("/api/v1/webhooks").set("Cookie", cookie).send(good);
    const res = await request(app).put(`/api/v1/webhooks/${created.body.id}`).set("Cookie", cookie)
      .send({ isActive: false });
    expect(res.status).toBe(200);
    expect(res.body.isActive).toBe(false);
  });
});
