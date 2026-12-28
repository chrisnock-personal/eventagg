import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";

const at = "2026-01-15T10:00:00.000Z";
const policy = { id: "p1", name: "Order lifecycle with a long policy name", domain: "orders", keyField: "payload.order.id", cradleField: "eventType", cradleValue: "ORDER_PLACED", graveField: "eventType", graveValue: "ORDER_DELIVERED", description: "", isActive: true, timeoutMs: 60000, createdAt: at, updatedAt: at, isGlobal: false };
const group = { id: "0f9c2a7e-5b1d-4c3a-9e88-1d2f3a4b5c6d", policyId: "p1", policyName: policy.name, aggregationKey: "ORD-2026-000123", keyField: policy.keyField, status: "timed_out", rawEventCount: 1, startTime: at, endTime: at, durationMs: 60000, closeReason: "timeout", lastRawEventAt: at };
const page1 = (data: unknown[]) => ({ data, total: data.length, page: 1, limit: 100, totalPages: 1 });

// Sample data for the Reports screen.
const stats = {
  totalGroups: 12, completed: 8, timedOut: 3, inProgress: 1, totalRawEvents: 40, avgDurationMs: 61000,
  byPolicy: [{ policyId: "p1", policyName: policy.name, total: 12, completed: 8, timedOut: 3, inProgress: 1, totalRawEvents: 40, avgDurationMs: 61000 }],
  throughput: [{ bucket: "2026-01-15T10:00:00.000Z", opened: 5, closed: 4 }],
};

// Sample audit rows (same shape as the audit API).
const auditRows = [
  { id: "a1", event_time: at, action: "policy.updated", entity_type: "policy", entity_id: "p1", actor: "tester", source_ip: "10.0.0.5", metadata: { name: "Orders" } },
  { id: "a2", event_time: at, action: "user.login", entity_type: "user", entity_id: "u2", actor: "alice", source_ip: "10.0.0.9", metadata: null },
];

async function mockApi(page: Page) {
  await page.route((url) => url.pathname.startsWith("/api/"), (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace("/api/v1", "");
    const json =
      path === "/auth/me" ? { id: "u1", username: "tester", role: "admin", passwordChanged: true, orgId: "o1", orgName: "Test Org" }
      : path === "/policies" ? [policy]
      : path === "/events" ? page1([group])
      : path === "/events/stats" ? stats
      : path === "/tenancy" ? { enabled: false }
      : path === "/audit" ? { rows: auditRows, total: auditRows.length }
      : {};
    return route.fulfill({ json });
  });
}

const fits = async (box: Locator) =>
  expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

const bigEnough = async (control: Locator) => {
  const box = (await control.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
};

const sections = [
  { key: "overview", label: "Overview", exportName: "Overview" },
  { key: "policies", label: "Policy Stats", exportName: "Policy Stats" },
  { key: "explorer", label: "Event Group Performance", exportName: "Event Group Performance" },
  { key: "audit", label: "Audit Log", exportName: "Audit Log" },
] as const;

for (const width of [360, 390, 1280]) {
  const phone = width < 600;
  test.describe(`Reports ${width}px`, () => {
    test.use({ viewport: { width, height: 780 } });
    test.beforeEach(async ({ page }) => {
      await mockApi(page);
      await page.goto("/");
      await page.getByRole("button", { name: "Reports", exact: true }).click();
      await expect(page.getByText("groups opened vs closed").or(page.getByText("avg · p50 · p95"))).toBeVisible();
    });

    test("no sideways scroll on the Reports card", async ({ page }) => {
      await fits(page.locator("html"));
      await page.screenshot({ path: `test-results/reports-${width}.png`, animations: "disabled" });
    });

    test("every section is reachable", async ({ page }) => {
      for (const s of sections) {
        if (phone) {
          await page.getByRole("combobox", { name: "Report section" }).selectOption(s.key);
        } else {
          await page.getByRole("button", { name: s.label, exact: true }).click();
        }
        if (phone) await expect(page.getByRole("combobox", { name: "Report section" })).toHaveValue(s.key);
        await expect(page.getByRole("button", { name: new RegExp(`^Export`) })).toBeVisible();
        await fits(page.locator("html"));
      }
    });

    test("phone picker, description and export are full width and tappable", async ({ page }) => {
      test.skip(!phone, "phone layout only");
      const select = page.getByRole("combobox", { name: "Report section" });
      const exportBtn = page.getByRole("button", { name: /^Export/ });
      await bigEnough(select);
      await bigEnough(exportBtn);
      const card = (await page.getByRole("combobox", { name: "Report section" }).evaluate((el) => el.closest("div[style*='overflow: hidden']")!.getBoundingClientRect().width));
      const selectBox = (await select.boundingBox())!;
      const exportBox = (await exportBtn.boundingBox())!;
      expect(selectBox.width).toBeGreaterThan(card * 0.85);
      expect(exportBox.width).toBeGreaterThan(card * 0.85);
      expect(exportBox.y).toBeGreaterThan(selectBox.y);
      await expect(exportBtn).toHaveText("Export Overview ⬇");
    });

    test("desktop tabs stay as tabs", async ({ page }) => {
      test.skip(phone, "desktop layout only");
      await expect(page.getByRole("combobox", { name: "Report section" })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Policy Stats", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Export", exact: true })).toBeVisible();
    });

    test("Audit Log export contains the filtered audit entries", async ({ page }) => {
      if (phone) {
        await page.getByRole("combobox", { name: "Report section" }).selectOption("audit");
      } else {
        await page.getByRole("button", { name: "Audit Log", exact: true }).click();
      }
      await page.getByPlaceholder("Filter by action…").fill("policy.");
      await expect(page.getByText("user.login")).toHaveCount(0);
      const download = page.waitForEvent("download");
      await page.getByRole("button", { name: phone ? "Export Audit Log ⬇" : "Export", exact: true }).click();
      await page.getByRole("button", { name: /JSON/ }).click();
      const file = await download;
      const json = JSON.parse(await readFile((await file.path())!, "utf8"));
      expect(json.entries.map((e: { action: string }) => e.action)).toEqual(["policy.updated"]);
      expect(json.filter.action).toBe("policy.");
    });

    test("Export works for each section", async ({ page }) => {
      for (const s of sections) {
        if (phone) {
          await page.getByRole("combobox", { name: "Report section" }).selectOption(s.key);
          await expect(page.getByRole("button", { name: `Export ${s.exportName} ⬇` })).toBeVisible();
          await page.getByRole("button", { name: `Export ${s.exportName} ⬇` }).click();
        } else {
          await page.getByRole("button", { name: s.label, exact: true }).click();
          await page.getByRole("button", { name: "Export", exact: true }).click();
        }
        await expect(page.getByText(`Export ${s.exportName}`, { exact: true })).toBeVisible();
        await fits(page.locator("html"));
        const download = page.waitForEvent("download");
        await page.getByRole("button", { name: /JSON/ }).click();
        const file = await download;
        expect(file.suggestedFilename()).toMatch(new RegExp(`^eventagg-${s.key}-`));
        const json = JSON.parse(await readFile((await file.path())!, "utf8"));
        const expectedSection = { overview: "overview", policies: "policy_stats", explorer: "group_explorer", audit: "audit_log" }[s.key];
        expect(json.section).toBe(expectedSection);
        if (s.key === "audit") {
          expect(json.entries).toEqual(auditRows);
          expect(json.count).toBe(auditRows.length);
        }
        // Let the export state settle before the next section.
        await expect(page.getByRole("button", { name: /^Export/ })).toBeVisible();
      }
    });
  });
}
