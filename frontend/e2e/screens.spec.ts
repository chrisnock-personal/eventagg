import { expect, test, type Locator, type Page } from "@playwright/test";

// Sample data for the sign-in, password, policies and webhooks screens.
const at = "2026-01-15T10:00:00.000Z";
const policy = { id: "p1", name: "Order lifecycle with a long policy name", domain: "orders", keyField: "payload.order.id", cradleField: "eventType", cradleValue: "ORDER_PLACED", graveField: "eventType", graveValue: "ORDER_DELIVERED", description: "", isActive: true, timeoutMs: 60000, createdAt: at, updatedAt: at, isGlobal: false };
const webhook = { id: "w1", name: "Billing hook", url: "https://hooks.example.test/eventagg", hasSecret: true, events: ["group_completed"], isActive: true, createdAt: at, updatedAt: at };
const signedIn = { id: "u1", username: "tester", role: "admin", passwordChanged: true, orgId: "o1", orgName: "Test Org" };

type Reply = { status?: number; body: unknown };

// Default answers for the signed-in app. A test overrides a path, or "METHOD /path".
const defaults: Record<string, Reply> = {
  "/auth/me": { body: signedIn },
  "/auth/users": { body: [] },
  "/policies": { body: [policy] },
  "/events": { body: { data: [], total: 0, page: 1, limit: 100, totalPages: 1 } },
  "/events/stats": { body: { totalGroups: 0, completed: 0, timedOut: 0, inProgress: 0, totalRawEvents: 0, avgDurationMs: 0, byPolicy: [], throughput: [] } },
  "/tenancy": { body: { enabled: false } },
  "/webhooks": { body: [webhook] },
  "/webhooks/deliveries": { body: [] },
};

async function mockApi(page: Page, overrides: Record<string, Reply> = {}) {
  const replies = { ...defaults, ...overrides };
  await page.route((url) => url.pathname.startsWith("/api/"), (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace("/api/v1", "");
    const reply = replies[`${req.method()} ${path}`] ?? replies[path] ?? { body: {} };
    return route.fulfill({ status: reply.status ?? 200, json: reply.body });
  });
}

const fits = async (box: Locator) =>
  expect(await box.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);

const notSignedIn: Record<string, Reply> = { "/auth/me": { status: 401, body: { error: "Not signed in" } } };

for (const width of [360, 390, 1280]) {
  test.describe(`Screens ${width}px`, () => {
    test.use({ viewport: { width, height: 780 } });

    test.describe("sign-in", () => {
      test.beforeEach(async ({ page }) => {
        await mockApi(page, notSignedIn);
        await page.goto("/");
        await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeVisible();
      });

      test("form fits the screen", async ({ page }) => {
        await expect(page.getByPlaceholder("admin")).toBeVisible();
        await expect(page.locator("input[type=password]")).toBeVisible();
        await fits(page.locator("html"));
        await page.screenshot({ path: `test-results/${width}-signin.png`, animations: "disabled" });
      });

      test("empty submit asks for both fields", async ({ page }) => {
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(page.getByText("Enter username and password")).toBeVisible();
      });

      test("a wrong password shows the server message", async ({ page }) => {
        await mockApi(page, { ...notSignedIn, "POST /auth/login": { status: 401, body: { error: "Invalid username or password" } } });
        await page.reload();
        await page.getByPlaceholder("admin").fill("tester");
        await page.locator("input[type=password]").fill("wrong-pass");
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
        await expect(page.getByText("Invalid username or password")).toBeVisible();
        await fits(page.locator("html"));
      });

      test("Enter in the password field sends the sign-in", async ({ page }) => {
        await mockApi(page, { ...notSignedIn, "POST /auth/login": { status: 401, body: { error: "Invalid username or password" } } });
        await page.reload();
        await page.getByPlaceholder("admin").fill("tester");
        const request = page.waitForRequest((r) => r.url().endsWith("/auth/login") && r.method() === "POST");
        await page.locator("input[type=password]").fill("wrong-pass");
        await page.locator("input[type=password]").press("Enter");
        expect((await request).postDataJSON()).toEqual({ username: "tester", password: "wrong-pass" });
      });
    });

    test.describe("change password", () => {
      test.beforeEach(async ({ page }) => {
        await mockApi(page, { "/auth/me": { body: { ...signedIn, passwordChanged: false } } });
        await page.goto("/");
        await expect(page.getByRole("button", { name: "Set new password" })).toBeVisible();
      });

      test("form fits the screen", async ({ page }) => {
        await expect(page.getByText("Change your password", { exact: true })).toBeVisible();
        await fits(page.locator("html"));
        await page.screenshot({ path: `test-results/${width}-change-password.png`, animations: "disabled" });
      });

      test("short and mismatched new passwords are refused", async ({ page }) => {
        const fields = page.locator("input[type=password]");
        await fields.nth(0).fill("current-pass");
        await fields.nth(1).fill("abc");
        await fields.nth(2).fill("abc");
        await page.getByRole("button", { name: "Set new password" }).click();
        await expect(page.getByText("New password must be at least 6 characters")).toBeVisible();
        await fields.nth(1).fill("longer-pass");
        await fields.nth(2).fill("other-pass");
        await page.getByRole("button", { name: "Set new password" }).click();
        await expect(page.getByText("Passwords do not match")).toBeVisible();
      });

      test("a valid change sends both passwords", async ({ page }) => {
        await mockApi(page, { "/auth/me": { body: { ...signedIn, passwordChanged: false } }, "POST /auth/change-password": { body: { ok: true } } });
        await page.reload();
        const fields = page.locator("input[type=password]");
        await fields.nth(0).fill("current-pass");
        await fields.nth(1).fill("new-pass-123");
        await fields.nth(2).fill("new-pass-123");
        const request = page.waitForRequest((r) => r.url().endsWith("/auth/change-password") && r.method() === "POST");
        await page.getByRole("button", { name: "Set new password" }).click();
        expect((await request).postDataJSON()).toEqual({ currentPassword: "current-pass", newPassword: "new-pass-123" });
      });
    });

    test.describe("signed in", () => {
      test.beforeEach(async ({ page }) => {
        await mockApi(page);
        await page.goto("/");
        await page.getByRole("button", { name: "Menu" }).click();
      });

      test("Aggregation Policies lists, searches and closes", async ({ page }) => {
        // The menu item opens a short list; the full editor is one tap further.
        await page.getByRole("button", { name: /Manage aggregation policies/ }).click();
        await expect(page.getByText(policy.name).first()).toBeVisible();
        await page.getByRole("button", { name: "Open full Policy Editor →" }).click();
        const panel = page.getByRole("dialog", { name: "Aggregation Policies" });
        await expect(panel).toContainText(policy.name);
        await fits(panel);
        await page.screenshot({ path: `test-results/${width}-policies.png`, animations: "disabled" });

        const search = panel.getByPlaceholder("Search by name, domain, or description…");
        await search.fill("no-such-policy");
        await expect(panel).not.toContainText(policy.name);
        await search.fill("");
        await expect(panel).toContainText(policy.name);

        await panel.getByRole("button", { name: "Close", exact: true }).click();
        await expect(panel).toHaveCount(0);
      });

      test("Webhooks lists configured endpoints and goes back", async ({ page }) => {
        await page.getByRole("button", { name: /Notify external endpoints/ }).click();
        await expect(page.getByText(webhook.name, { exact: true })).toBeVisible();
        await fits(page.locator("html"));
        await page.screenshot({ path: `test-results/${width}-webhooks.png`, animations: "disabled" });
        await page.getByRole("button", { name: "Back", exact: true }).click();
        await expect(page.getByRole("button", { name: /Notify external endpoints/ })).toBeVisible();
      });
    });
  });
}
