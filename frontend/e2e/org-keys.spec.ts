import { expect, test, type Page } from "@playwright/test";

// Sample data only: the API is mocked, no live calls.
const at = "2026-01-15T10:00:00.000Z";
const storedOrg = { id: "o1", name: "Sample Org", slug: "sample-org", ingestApiKey: null, hasIngestKey: true, snmpCommunity: "public", isActive: true, createdAt: at, updatedAt: at };
const firstKey = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678abcdef01";
const newKey = "0f1e2d3c4b5a69788796a5b4c3d2e1f00fedcba987654321";
const createdOrg = { ...storedOrg, id: "o2", name: "New Org", slug: "new-org", ingestApiKey: firstKey };
const rotatedOrg = { ...storedOrg, ingestApiKey: newKey };

const page1 = (data: unknown[]) => ({ data, total: data.length, page: 1, limit: 100, totalPages: 1 });

async function mockApi(page: Page) {
  let orgs = [storedOrg];
  await page.route((url) => url.pathname.startsWith("/api/"), async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace("/api/v1", "");
    if (path === "/orgs" && req.method() === "POST") {
      orgs = [...orgs, createdOrg];
      return route.fulfill({ json: createdOrg });
    }
    if (path === "/orgs/o1" && req.method() === "PUT") {
      const body = JSON.parse(req.postData() ?? "{}");
      if (body.regenerateKey) return route.fulfill({ json: rotatedOrg });
      return route.fulfill({ json: storedOrg });
    }
    if (path === "/orgs" && req.method() === "GET") {
      // Stored keys come back hashed: no plaintext in list reads.
      return route.fulfill({ json: orgs.map((o) => ({ ...o, ingestApiKey: null })) });
    }
    const json =
      path === "/auth/me" ? { id: "u1", username: "admin", role: "superadmin", passwordChanged: true, orgId: null, orgName: null }
      : path === "/policies" ? []
      : path === "/events" ? page1([])
      : path === "/events/stats" ? { totalGroups: 0, completed: 0, timedOut: 0, inProgress: 0, totalRawEvents: 0, avgDurationMs: 0, byPolicy: [], throughput: [] }
      : path === "/tenancy" ? { enabled: false }
      : {};
    return route.fulfill({ json });
  });
}

const fits = async (page: Page) =>
  expect(await page.locator("html").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

for (const width of [390, 1280]) {
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height: 780 } });
    test.beforeEach(async ({ page }) => {
      await mockApi(page);
      await page.goto("/");
      await page.getByTitle("Menu").click();
      await page.getByRole("button", { name: /Organizations/ }).first().click();
      await expect(page.getByText("New organisation")).toBeVisible();
    });

    test("stored key shows the hash note, never the key", async ({ page }) => {
      await expect(page.getByText("Ingest key stored as a hash. Rotate key to get a new one.")).toBeVisible();
      await expect(page.getByText(firstKey)).toHaveCount(0);
      await fits(page);
    });

    test("new key is shown after create, masked until asked", async ({ page }) => {
      await page.getByPlaceholder("Organisation name").fill("New Org");
      await page.getByRole("button", { name: "+ Create" }).click();
      await expect(page.getByText(`Ingest key: ${"•".repeat(24)}`)).toBeVisible();
      await expect(page.getByText(firstKey)).toHaveCount(0);
      await page.getByRole("button", { name: "show" }).click();
      await expect(page.getByText(`Ingest key: ${firstKey}`)).toBeVisible();
      await fits(page);
    });

    test("rotate shows the new key once", async ({ page }) => {
      await page.getByRole("button", { name: "Rotate key" }).first().click();
      await page.getByRole("button", { name: "show" }).click();
      await expect(page.getByText(`Ingest key: ${newKey}`)).toBeVisible();
      await expect(page.getByText("Ingest key stored as a hash")).toHaveCount(0);
      await fits(page);
    });
  });
}
