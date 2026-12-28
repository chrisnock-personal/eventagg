import { expect, test, type Locator, type Page } from "@playwright/test";

const at = "2026-01-15T10:00:00.000Z";
const policy = { id: "p1", name: "Order lifecycle with a long policy name", domain: "orders", keyField: "payload.order.id", cradleField: "eventType", cradleValue: "ORDER_PLACED", graveField: "eventType", graveValue: "ORDER_DELIVERED", description: "", isActive: true, timeoutMs: 60000, createdAt: at, updatedAt: at, isGlobal: false };
const group = { id: "0f9c2a7e-5b1d-4c3a-9e88-1d2f3a4b5c6d", policyId: "p1", policyName: policy.name, aggregationKey: "ORD-2026-000123", keyField: policy.keyField, status: "timed_out", rawEventCount: 1, startTime: at, endTime: at, durationMs: 60000, closeReason: "timeout", lastRawEventAt: at };
const raw = { eventId: "e1", sequence: 1, isCradle: true, isGrave: false, timestamp: at, body: { eventType: "ORDER_PLACED" }, eventSequenceNumber: 1 };
const page1 = (data: unknown[]) => ({ data, total: data.length, page: 1, limit: 100, totalPages: 1 });

async function mockApi(page: Page) {
  await page.route((url) => url.pathname.startsWith("/api/"), (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    const json =
      path === "/auth/me" ? { id: "u1", username: "tester", role: "admin", passwordChanged: true, orgId: "o1", orgName: "Test Org" }
      : path === "/policies" ? [policy]
      : path === "/events" ? page1([group])
      : path === "/events/stats" ? { totalGroups: 1, completed: 0, timedOut: 1, inProgress: 0, totalRawEvents: 1, avgDurationMs: 60000, byPolicy: [], throughput: [] }
      : path === `/events/${group.id}` ? { ...group, rawEvents: [raw] }
      : path === `/events/${group.id}/raw-events` ? [raw]
      : path === "/tenancy" ? { enabled: false }
      : {};
    return route.fulfill({ json });
  });
}

const fits = async (box: Locator) =>
  expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

const bigEnough = async (button: Locator) => {
  const box = (await button.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
};

for (const width of [360, 390, 1280]) {
  const phone = width < 600;
  test.describe(`${width}px`, () => {
    test.use({ viewport: { width, height: 780 } });
    test.beforeEach(async ({ page }) => {
      await mockApi(page);
      await page.goto("/");
    });

    test("event list and detail", async ({ page }) => {
      const row = phone ? page.getByRole("list", { name: "Event groups" }).getByRole("button") : page.locator("tbody tr").first();
      await expect(row).toContainText(group.aggregationKey);
      await expect(page.locator("table")).toHaveCount(phone ? 0 : 1);
      await page.screenshot({ path: `test-results/${width}-list.png`, animations: "disabled" });
      await row.click();
      const sheet = page.getByRole("dialog", { name: "Event group" });
      await expect(sheet).toContainText(group.id);
      expect((await sheet.boundingBox())!.width).toBeCloseTo(phone ? width : 520, 0);
      await bigEnough(sheet.getByRole("button", { name: "Close" }));
      await expect(sheet.getByRole("button", { name: "Back" })).toBeVisible({ visible: phone });
      if (phone) await bigEnough(sheet.getByRole("button", { name: "Back" }));
      await page.screenshot({ path: `test-results/${width}-detail.png`, animations: "disabled" });
      await fits(sheet);
      await sheet.getByRole("button", { name: phone ? "Back" : "Close" }).click();
      await expect(sheet).toHaveCount(0);
    });

    test("policy drawer and editor", async ({ page }) => {
      await page.getByRole("button", { name: "Menu" }).click();
      await page.getByRole("button", { name: /Manage aggregation policies/ }).click();
      await page.getByRole("button", { name: /Open full Policy Editor/ }).click();
      const drawer = page.getByRole("dialog", { name: "Aggregation Policies" });
      expect((await drawer.boundingBox())!.width).toBeCloseTo(phone ? width : 560, 0);
      await bigEnough(drawer.getByRole("button", { name: "Close" }));
      await page.screenshot({ path: `test-results/${width}-policies.png`, animations: "disabled" });
      await fits(drawer);
      await drawer.getByRole("button", { name: /New Policy/ }).click();
      const editor = page.locator(".modal-box");
      const columns = await editor.locator(".cond-grid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      expect(columns).toBe(phone ? 1 : 3);
      expect((await editor.boundingBox())!.width).toBeCloseTo(phone ? width : 620, 0);
      await fits(editor);
      await bigEnough(editor.getByRole("button", { name: "Close" }));
      await page.screenshot({ path: `test-results/${width}-editor.png`, animations: "disabled" });
    });
  });
}
