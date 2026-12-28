import { expect, test, type Page } from "@playwright/test";

// Admin sections from the Menu (System Health, Backup, DB Maintenance, Settings) at 360, 390 and 1280 px.
// Sample data only; the API is answered in the test. Each section must show its title, scroll no
// sideways, and raise no page errors.
const at = "2026-01-15T10:00:00.000Z";
const signedIn = { id: "u1", username: "tester", role: "admin", passwordChanged: true, orgId: "o1", orgName: "Test Org" };

const defaults: Record<string, unknown> = {
  "/auth/me": signedIn,
  "/auth/users": [],
  "/policies": [],
  "/events": { data: [], total: 0, page: 1, limit: 100, totalPages: 1 },
  "/events/stats": { totalGroups: 0, completed: 0, timedOut: 0, inProgress: 0, totalRawEvents: 0, avgDurationMs: 0, byPolicy: [], throughput: [] },
  "/tenancy": { enabled: false },
  "/webhooks": [],
  "/webhooks/deliveries": [],
  "/health": { status: "ok", uptimeSeconds: 3600, createdAt: at },
  "/system/health": {
    backend: { node_version: "v22.14.0", uptime_human: "1h 0m" },
    database: { active_queries: 0, completed_24h: 0, in_progress: 0, size: "12 MB", table_sizes: [{ table: "events", size: "8 MB" }], timed_out_24h: 0 },
    system: { cpu_pct: 12, disk_total_mb: 51200, disk_used_mb: 10240, disk_used_pct: 20, mem_total_mb: 4096, mem_used_mb: 900, mem_used_pct: 22 },
  },
  "/system/logs/sizes": [],
  "/system/logs/backend": { lines: [] },
  "/admin/backup/info": { db_size: "12 MB", counts: { policies: 0, in_progress: 0, completed: 0, audit_entries: 0 }, encryption: { recipients: 0, ageAvailable: false } },
  "/admin/db/stats": { tables: [], totalBytes: 0 },
  "/admin/settings": { tls: { enabled: false }, smtp: { host: "", port: 587 }, tenancy: { enabled: false } },
};

async function mockApi(page: Page) {
  await page.route((url) => url.pathname.startsWith("/api/"), (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    const body = Object.prototype.hasOwnProperty.call(defaults, path) ? defaults[path] : {};
    return route.fulfill({ status: 200, json: body });
  });
}

// [menu label, heading shown on the page]
const SECTIONS: [string, string][] = [
  ["System Health", "System Health"],
  ["Backup", "Backup & Restore"],
  ["DB Maintenance", "Database Maintenance"],
  ["Settings", "Settings"],
];

for (const width of [360, 390, 1280]) {
  test.describe(`Admin sections ${width}px`, () => {
    test.use({ viewport: { width, height: 800 } });

    for (const [section, heading] of SECTIONS) {
      test(`${section} shows its title, fits the screen and raises no page errors`, async ({ page }) => {
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        await mockApi(page);
        await page.goto("/");
        await page.getByRole("button", { name: "Menu" }).click();
        await page.getByRole("button", { name: new RegExp(section) }).first().click();
        await expect(page.getByText(heading, { exact: true }).first()).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        expect(overflow, `${section} at ${width}px scrolls sideways`).toBeLessThanOrEqual(0);
        expect(errors, `${section} at ${width}px page errors`).toEqual([]);
      });
    }
  });
}
