import { describe, it, expect } from "vitest";
import request from "supertest";
import app from "../app";
import { createTestOrg, createTestUser, loginAs, TEST_PASSWORD } from "../test/helpers";

// A viewer must not be able to delete event groups: deletes are for editors and admins only,
// the same rule as writing policies and webhooks.
describe("event delete role", () => {
  it("refuses a viewer with 403 before looking the event up", async () => {
    const org = await createTestOrg();
    const viewer = await createTestUser(org.id, "viewer");
    const cookie = await loginAs(app, viewer.username, TEST_PASSWORD);

    const res = await request(app).delete("/api/v1/events/00000000-0000-0000-0000-000000000000").set("Cookie", cookie);

    expect(res.status).toBe(403);
  });
});
