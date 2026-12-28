import { expect, test, type Locator, type Page } from "@playwright/test";

// Ingest key panel (Organizations, superadmin). The server stores only a hash,
// so a key is shown in plain text once: in the response that creates or rotates it.
const at = "2026-01-15T10:00:00.000Z";
const KEY_CREATED = "ingest-test-key-created-0001";
const KEY_ROTATED = "ingest-test-key-rotated-0002";
const signedIn = { id: "u1", username: "tester", role: "superadmin", passwordChanged: true, orgId: null, orgName: null };
const page1 = (data: unknown[]) => ({ data, total: data.length, page: 1, limit: 100, totalPages: 1 });

type Org = { id: string; name: string; slug: string; ingestApiKey: string | null; hasIngestKey: boolean; snmpCommunity: string; isActive: boolean; createdAt: string; updatedAt: string };
const org = (id: string, name: string, slug: string): Org => ({
  id, name, slug, ingestApiKey: null, hasIngestKey: true, snmpCommunity: "community-test",
  isActive: true, createdAt: at, updatedAt: at,
});

let orgs: Org[] = [];
let createdName = "";

async function mockApi(page: Page) {
  orgs = [org("o1", "Test Org", "test-org")];
  await page.route((url) => url.pathname.startsWith("/api/"), (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace("/api/v1", "");
    const method = req.method();
    const json = (body: unknown) => route.fulfill({ json: body });

    if (path === "/auth/me") return json(signedIn);
    if (path === "/orgs" && method === "GET") return json(orgs);
    if (path === "/orgs" && method === "POST") {
      const body = req.postDataJSON() as { name: string };
      createdName = body.name;
      const created = { ...org("o2", body.name, "new-org"), ingestApiKey: KEY_CREATED };
      orgs = [...orgs, { ...created, ingestApiKey: null }];
      return json(created);
    }
    if (path === "/orgs/o1" && method === "PUT") {
      const body = req.postDataJSON() as { regenerateKey?: boolean };
      const target = orgs.find(o => o.id === "o1")!;
      if (body.regenerateKey) return json({ ...target, ingestApiKey: KEY_ROTATED });
      return json(target);
    }
    if (path === "/policies") return json([]);
    if (path === "/events") return json(page1([]));
    if (path === "/events/stats") return json({ totalGroups: 0, completed: 0, timedOut: 0, inProgress: 0, totalRawEvents: 0, avgDurationMs: 0, byPolicy: [], throughput: [] });
    if (path === "/tenancy") return json({ enabled: true });
    if (path === "/webhooks") return json([]);
    return json({});
  });
}

// Opens Menu, then Organizations (superadmin only).
async function openOrganizations(page: Page) {
  await page.goto("/");
  await page.getByTitle("Menu").click();
  await page.getByRole("button", { name: /Organizations/ }).click();
  await expect(page.getByText("New organisation")).toBeVisible();
}

const fits = async (box: Locator) =>
  expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

for (const width of [390, 1280]) {
  test.describe(`Ingest key panel ${width}px`, () => {
    test.use({ viewport: { width, height: 780 } });
    test.beforeEach(async ({ page }) => {
      await mockApi(page);
    });

    test("a stored key shows the hash note and no key", async ({ page }) => {
      await openOrganizations(page);
      await expect(page.getByText("Ingest key stored as a hash. Rotate key to get a new one.")).toBeVisible();
      await expect(page.getByRole("button", { name: "show" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "copy" })).toHaveCount(0);
      await expect(page.getByText(KEY_CREATED)).toHaveCount(0);
      await fits(page.locator("html"));
    });

    test("a new key is shown once after create, then only the hash note", async ({ page }) => {
      await openOrganizations(page);
      await page.getByPlaceholder("Organisation name").fill("New Org");
      await page.getByRole("button", { name: "+ Create" }).click();

      // The new org's key is masked until shown.
      await expect(page.getByRole("button", { name: "show" })).toHaveCount(1);
      await expect(page.getByText(KEY_CREATED)).toHaveCount(0);
      await page.getByRole("button", { name: "show" }).click();
      await expect(page.getByText(KEY_CREATED)).toBeVisible();
      await fits(page.locator("html"));

      // After a reload the server returns only the hash, so the key is gone.
      await page.reload();
      await openOrganizations(page);
      expect(createdName).toBe("New Org");
      await expect(page.getByText("Ingest key stored as a hash. Rotate key to get a new one.")).toHaveCount(2);
      await expect(page.getByRole("button", { name: "show" })).toHaveCount(0);
      await expect(page.getByText(KEY_CREATED)).toHaveCount(0);
    });

    test("a rotated key is shown once, then only the hash note", async ({ page }) => {
      await openOrganizations(page);
      await expect(page.getByText("Ingest key stored as a hash. Rotate key to get a new one.")).toBeVisible();

      await page.getByRole("button", { name: "Rotate key" }).click();
      await expect(page.getByRole("button", { name: "show" })).toHaveCount(1);
      await page.getByRole("button", { name: "show" }).click();
      await expect(page.getByText(KEY_ROTATED)).toBeVisible();
      await fits(page.locator("html"));

      await page.reload();
      await openOrganizations(page);
      await expect(page.getByText("Ingest key stored as a hash. Rotate key to get a new one.")).toBeVisible();
      await expect(page.getByText(KEY_ROTATED)).toHaveCount(0);
      await expect(page.getByRole("button", { name: "show" })).toHaveCount(0);
    });
  });
}
