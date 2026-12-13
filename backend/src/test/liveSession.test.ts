import { describe, it, expect } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../app";
import { createTestOrg, createTestUser, loginAs, TEST_PASSWORD } from "./helpers";

// Issue #22: the session JWT carried role and org and was never checked
// against the database, so disabling, demoting or deleting a user (or signing
// out) left existing sessions working for up to 8h.

function bearer(cookie: string[]): string {
  const session = cookie.map((c) => c.split(";")[0]).find((c) => c.startsWith("ag_session="))!;
  return `Bearer ${session.slice("ag_session=".length)}`;
}

async function orgAdminAndMember(role: "viewer" | "editor" | "admin" = "editor") {
  const org = await createTestOrg();
  const admin = await createTestUser(org.id, "admin");
  const adminCookie = await loginAs(app, admin.username, TEST_PASSWORD);
  const member = await createTestUser(org.id, role);
  const memberCookie = await loginAs(app, member.username, TEST_PASSWORD);
  return { org, admin, adminCookie, member, memberCookie };
}

describe("sessions follow the user's current state (#22)", () => {
  it("ends a disabled user's session at once", async () => {
    const { adminCookie, member, memberCookie } = await orgAdminAndMember();
    expect((await request(app).get("/api/v1/policies").set("Cookie", memberCookie)).status).toBe(200);

    const off = await request(app).put(`/api/v1/auth/users/${member.id}`).set("Cookie", adminCookie)
      .send({ isActive: false });
    expect(off.status).toBe(200);

    expect((await request(app).get("/api/v1/policies").set("Cookie", memberCookie)).status).toBe(401);
    expect((await request(app).get("/api/v1/auth/me").set("Cookie", memberCookie)).status).toBe(401);
  });

  it("doesn't revive the old session when the account is enabled again", async () => {
    const { adminCookie, member, memberCookie } = await orgAdminAndMember();
    await request(app).put(`/api/v1/auth/users/${member.id}`).set("Cookie", adminCookie).send({ isActive: false });
    await request(app).put(`/api/v1/auth/users/${member.id}`).set("Cookie", adminCookie).send({ isActive: true });

    expect((await request(app).get("/api/v1/policies").set("Cookie", memberCookie)).status).toBe(401);
    // Signing in again works.
    const fresh = await loginAs(app, member.username, TEST_PASSWORD);
    expect((await request(app).get("/api/v1/policies").set("Cookie", fresh)).status).toBe(200);
  });

  it("applies a demotion at once", async () => {
    const { adminCookie, member, memberCookie } = await orgAdminAndMember("admin");
    expect((await request(app).get("/api/v1/auth/users").set("Cookie", memberCookie)).status).toBe(200);

    const demote = await request(app).put(`/api/v1/auth/users/${member.id}`).set("Cookie", adminCookie)
      .send({ role: "viewer" });
    expect(demote.status).toBe(200);

    // Still signed in, but as a viewer now: no user admin, no policy writes.
    const me = await request(app).get("/api/v1/auth/me").set("Cookie", memberCookie);
    expect(me.status).toBe(200);
    expect(me.body.role).toBe("viewer");
    expect((await request(app).get("/api/v1/auth/users").set("Cookie", memberCookie)).status).toBe(403);
    expect((await request(app).post("/api/v1/auth/users").set("Cookie", memberCookie)
      .send({ username: "x-demoted", email: "x-demoted@test.local", password: "secret-123" })).status).toBe(403);
  });

  it("ends a deleted user's session at once", async () => {
    const { adminCookie, member, memberCookie } = await orgAdminAndMember("admin");
    const del = await request(app).delete(`/api/v1/auth/users/${member.id}`).set("Cookie", adminCookie);
    expect(del.status).toBe(204);

    expect((await request(app).get("/api/v1/auth/users").set("Cookie", memberCookie)).status).toBe(401);
  });

  it("ends a session moved out of its org by the superadmin", async () => {
    const { member, memberCookie } = await orgAdminAndMember("admin");
    const otherOrg = await createTestOrg();
    const superadmin = await createTestUser(null, "superadmin");
    const superCookie = await loginAs(app, superadmin.username, TEST_PASSWORD);

    const moved = await request(app).put(`/api/v1/orgs/users/${member.id}`).set("Cookie", superCookie)
      .send({ orgId: otherOrg.id, role: "viewer" });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);

    const me = await request(app).get("/api/v1/auth/me").set("Cookie", memberCookie);
    expect(me.body).toMatchObject({ orgId: otherOrg.id, role: "viewer" });
    expect((await request(app).get("/api/v1/auth/users").set("Cookie", memberCookie)).status).toBe(403);
  });

  it("signing out ends a copied Bearer token too", async () => {
    const { memberCookie } = await orgAdminAndMember();
    const copy = bearer(memberCookie);
    expect((await request(app).get("/api/v1/policies").set("Authorization", copy)).status).toBe(200);

    expect((await request(app).post("/api/v1/auth/logout").set("Cookie", memberCookie)).status).toBe(204);

    expect((await request(app).get("/api/v1/policies").set("Authorization", copy)).status).toBe(401);
    expect((await request(app).get("/api/v1/policies").set("Cookie", memberCookie)).status).toBe(401);
  });

  it("a password change ends the other sessions and keeps this one", async () => {
    const { member, memberCookie } = await orgAdminAndMember();
    const laptop = await loginAs(app, member.username, TEST_PASSWORD);

    const changed = await request(app).post("/api/v1/auth/change-password").set("Cookie", memberCookie)
      .send({ currentPassword: TEST_PASSWORD, newPassword: "a-new-password-456" });
    expect(changed.status).toBe(200);
    const reissued = changed.headers["set-cookie"] as unknown as string[];

    expect((await request(app).get("/api/v1/policies").set("Cookie", laptop)).status).toBe(401);
    expect((await request(app).get("/api/v1/policies").set("Cookie", reissued)).status).toBe(200);
  });

  it("an admin's password reset ends the user's sessions", async () => {
    const { adminCookie, member, memberCookie } = await orgAdminAndMember();
    const reset = await request(app).put(`/api/v1/auth/users/${member.id}`).set("Cookie", adminCookie)
      .send({ password: "reset-by-admin-789" });
    expect(reset.status).toBe(200);

    expect((await request(app).get("/api/v1/policies").set("Cookie", memberCookie)).status).toBe(401);
  });

  it("keeps sessions issued before the upgrade working", async () => {
    const org = await createTestOrg();
    const user = await createTestUser(org.id, "editor");
    // A token in the old shape: no sessionVersion claim.
    const token = jwt.sign({
      id: user.id, username: user.username, email: `${user.username}@test.local`, role: "editor",
      passwordChanged: true, orgId: org.id, orgName: null,
    }, (process.env.JWT_SECRET ?? "").split(",")[0], { expiresIn: 600 });
    expect((await request(app).get("/api/v1/policies").set("Authorization", `Bearer ${token}`)).status).toBe(200);
  });
});
