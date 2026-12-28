import { expect, test, type Locator, type Page } from "@playwright/test";

const at = "2026-01-15T10:00:00.000Z";
const policy = { id: "p1", name: "Order lifecycle with a long policy name", domain: "orders", keyField: "payload.order.id", cradleField: "eventType", cradleValue: "ORDER_PLACED", graveField: "eventType", graveValue: "ORDER_DELIVERED", description: "", isActive: true, timeoutMs: 60000, createdAt: at, updatedAt: at, isGlobal: false };
const group = { id: "0f9c2a7e-5b1d-4c3a-9e88-1d2f3a4b5c6d", policyId: "p1", policyName: policy.name, aggregationKey: "ORD-2026-000123", keyField: policy.keyField, status: "timed_out", rawEventCount: 1, startTime: at, endTime: at, durationMs: 60000, closeReason: "timeout", lastRawEventAt: at };
const raw = { eventId: "e1", sequence: 1, isCradle: true, isGrave: false, timestamp: at, body: { eventType: "ORDER_PLACED" }, eventSequenceNumber: 1 };
const page1 = (data: unknown[]) => ({ data, total: data.length, page: 1, limit: 100, totalPages: 1 });

// Event queries seen by the mock, in order (for the date-range test).
const eventQueries: string[] = [];
// Only the date-range test turns on from/to filtering; other tests keep the full list.
let filterByDate = false;
// The group's start is at, so a from/to window keeps it only when it covers that instant.
const inDateRange = (url: URL) => {
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  return !filterByDate || ((!from || at >= from) && (!to || at <= to));
};

async function mockApi(page: Page) {
  eventQueries.length = 0;
  filterByDate = false;
  await page.route((url) => url.pathname.startsWith("/api/"), (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace("/api/v1", "");
    if (path === "/events") eventQueries.push(url.search);
    const json =
      path === "/auth/me" ? { id: "u1", username: "tester", role: "admin", passwordChanged: true, orgId: "o1", orgName: "Test Org" }
      : path === "/policies" ? [policy]
      : path === "/events" ? page1(inDateRange(url) ? [group] : [])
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

// The browser lays out in 1/64 px steps, so a 44 px minimum can read 43.99999 px. Round to 0.01 px first.
const px = (n: number) => Math.round(n * 100) / 100;
const bigEnough = async (button: Locator) => {
  const box = (await button.boundingBox())!;
  expect(px(box.width)).toBeGreaterThanOrEqual(44);
  expect(px(box.height)).toBeGreaterThanOrEqual(44);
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

    test("main page header, totals and filters", async ({ page }) => {
      const noSideways = () => fits(page.locator("html"));
      await expect(page.getByText("GET /api/v1/events")).toBeVisible();
      await noSideways();

      // Header and view switch
      await expect(page.getByText("event streams, swallowed whole")).toBeVisible({ visible: !phone });
      await page.getByRole("button", { name: "Auto-refresh" }).click();
      await expect(page.getByRole("button", { name: phone ? "Live" : "Live · 10s", exact: true })).toBeVisible();
      await noSideways();
      await expect(page.getByRole("button", { name: "Reports", exact: true })).toHaveCount(1);
      if (phone) {
        const reports = (await page.getByRole("button", { name: "Reports", exact: true }).boundingBox())!;
        expect(reports.y).toBeGreaterThan(56);
        await bigEnough(page.getByRole("button", { name: "Menu" }));
        await page.getByRole("button", { name: "Menu" }).click();
        await expect(page.getByText("tester")).toBeVisible();
        await expect(page.getByText("event streams, swallowed whole")).toBeVisible();
        await page.getByRole("button", { name: "Menu" }).click();
      }

      // Totals: all six, and on phones Event Groups takes the full row
      const totals = page.getByRole("group", { name: "Totals" });
      for (const label of ["Event Groups", "Completed", "In Progress", "Timed Out", "Policies", "Raw Events"]) await expect(totals).toContainText(label);
      const [wide, half] = [(await totals.locator("> div").nth(0).boundingBox())!, (await totals.locator("> div").nth(1).boundingBox())!];
      expect(wide.width / half.width).toBeCloseTo(phone ? 2 : 1, 0);

      for (const view of ["events", "reports"]) {
        if (view === "reports") await page.getByRole("button", { name: "Reports", exact: true }).click();
        if (view === "reports" && phone) await page.getByRole("combobox", { name: "Report section" }).selectOption("explorer");
        if (view === "reports" && !phone) await page.getByRole("button", { name: "Event Group Performance" }).click();
        await noSideways();
        const open = page.getByRole("button", { name: /^Filters/ });
        if (!phone) {
          await expect(open).toHaveCount(0);
          await expect(page.getByRole("textbox", { name: "Key" })).toBeVisible();
          continue;
        }
        await expect(page.getByRole("textbox", { name: "Key" })).toHaveCount(0);
        await bigEnough(open);
        await expect(open).toContainText("1 active");
        await page.screenshot({ path: `test-results/${width}-${view}.png`, animations: "disabled", fullPage: true });
        await open.click();
        const sheet = page.getByRole("group", { name: "Filters" });
        for (const label of ["Status", "Policy", "Date", "Key", "Body"]) await expect(sheet.getByText(label, { exact: true })).toBeVisible();
        await sheet.getByRole("textbox", { name: "Key" }).fill("ORD-1");
        await sheet.getByRole("textbox", { name: "Body" }).fill("amount=5");
        await sheet.getByRole("button", { name: "All policies" }).click();
        await noSideways();
        await sheet.getByRole("button", { name: policy.name.slice(0, 20) }).click();
        await sheet.getByText("Filters", { exact: true }).click(); // closes the policy list
        await sheet.getByRole("combobox").first().selectOption("custom");
        await expect(sheet.getByText("Custom range")).toBeVisible({ visible: view === "events" });
        await noSideways();
        await page.screenshot({ path: `test-results/${width}-${view}-filters.png`, animations: "disabled", fullPage: true });
        for (const name of ["Done", "Clear all", "Apply"]) await bigEnough(sheet.getByRole("button", { name, exact: true }));
        await sheet.getByRole("button", { name: "Clear all", exact: true }).click();
        await expect(sheet.getByRole("textbox", { name: "Key" })).toHaveValue("");
        await expect(sheet.getByRole("textbox", { name: "Body" })).toHaveValue("");
        await sheet.getByRole("button", { name: "Apply" }).click();
        await expect(open).not.toContainText("active");
        await page.reload();
        if (view === "reports") break;
      }
    });

    test("custom date range: From and To take dates and filter the results", async ({ page }) => {
      const noSideways = () => fits(page.locator("html"));
      filterByDate = true;
      if (phone) await page.getByRole("button", { name: /^Filters/ }).click();
      const scope = phone ? page.getByRole("group", { name: "Filters" }) : page;
      const dateSelect = scope.locator("select").filter({ has: page.locator('option[value="6m"]') }).first();
      await dateSelect.selectOption("custom");

      const from = scope.locator('input[type="date"][aria-label="From"]');
      const to = scope.locator('input[type="date"][aria-label="To"]');
      await expect(from).toBeVisible();
      await expect(to).toBeVisible();
      if (phone) {
        await bigEnough(from);
        await bigEnough(to);
      }
      await from.fill("2026-01-10");
      await to.fill("2026-01-20");
      await expect.poll(() => eventQueries.at(-1) ?? "").toContain("from=2026-01-10T00%3A00%3A00.000Z");
      await expect.poll(() => eventQueries.at(-1) ?? "").toContain("to=2026-01-20T23%3A59%3A59.999Z");
      if (phone) await scope.getByRole("button", { name: "Apply" }).click();
      await expect(page.getByText(group.aggregationKey)).toBeVisible();
      await noSideways();

      // Moving From past the group's start removes it from the results.
      if (phone) await page.getByRole("button", { name: /^Filters/ }).click();
      await from.fill("2026-01-16");
      await expect.poll(() => eventQueries.at(-1) ?? "").toContain("from=2026-01-16");
      if (phone) await scope.getByRole("button", { name: "Apply" }).click();
      await expect(page.getByText(group.aggregationKey)).toHaveCount(0);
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
