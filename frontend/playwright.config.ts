import { defineConfig } from "@playwright/test";

// The API is mocked in the tests, so only the Vite dev server is needed.
export default defineConfig({
  testDir: "./e2e",
  use: {
    baseURL: "http://127.0.0.1:5199",
    launchOptions: process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {},
  },
  webServer: { command: "npx vite --host 127.0.0.1 --port 5199 --strictPort", url: "http://127.0.0.1:5199" },
});
