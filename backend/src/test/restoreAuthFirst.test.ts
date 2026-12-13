import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import app from "../app";
import { createTestOrg, createTestUser, loginAs, TEST_PASSWORD } from "./helpers";

// Issue #21: /api/v1/admin/restore must answer 401/403 before it reads the
// (up to 1 GB) dump. Each request here announces a 100 MB body but sends only
// 1 KB of it and then waits: a server that checks auth first replies at once,
// while one that buffers the body first never replies (it is still waiting
// for the other 99.99 MB).

const ANNOUNCED = 100 * 1024 * 1024;
const WAIT_MS = 3_000;

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function partialRestore(cookie?: string[]): Promise<number | "no reply"> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = { "Content-Type": "application/sql", "Content-Length": ANNOUNCED };
    if (cookie) headers.Cookie = cookie.map((c) => c.split(";")[0]).join("; ");
    const req = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api/v1/admin/restore", headers });
    const timer = setTimeout(() => { req.destroy(); resolve("no reply"); }, WAIT_MS);
    req.on("response", (res) => { clearTimeout(timer); res.resume(); req.destroy(); resolve(res.statusCode!); });
    req.on("error", (err) => { clearTimeout(timer); reject(err); });
    req.write("-- " + "x".repeat(1021) + "\n");
    // Deliberately not ended: the rest of the "dump" never arrives.
  });
}

describe("restore checks the caller before reading the dump (#21)", () => {
  it("answers an anonymous upload with 401 without waiting for the body", async () => {
    expect(await partialRestore()).toBe(401);
  });

  it("answers a signed-in non-admin with 403 without waiting for the body", async () => {
    const org = await createTestOrg();
    const viewer = await createTestUser(org.id, "viewer");
    const cookie = await loginAs(app, viewer.username, TEST_PASSWORD);
    expect(await partialRestore(cookie)).toBe(403);
  });

  it("still reads the body for the instance admin", async () => {
    const superadmin = await createTestUser(null, "superadmin");
    const cookie = await loginAs(app, superadmin.username, TEST_PASSWORD);
    // The admin's upload is accepted and read in full, so with the rest of
    // the body missing there is no early answer.
    expect(await partialRestore(cookie)).toBe("no reply");
  }, 10_000);
});
