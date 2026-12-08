import { defineConfig } from "@playwright/test";

const baseURL = "http://127.0.0.1:4180";

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.pw.ts",
  use: { baseURL },
  webServer: {
    command: "npm start -- --host 127.0.0.1 --port 4180 --strictPort",
    url: baseURL,
    env: { VITE_BACKEND_URL: "/demo-api" },
  },
});
