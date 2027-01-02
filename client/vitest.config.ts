import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";
import { readFileSync } from "node:fs";

const __dir = import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname);

export default defineConfig({
  // The id gateway imports the sign-in page as text, the way Wrangler does
  plugins: [react(), { name: "html-text", enforce: "pre", load: (id: string) => (id.endsWith("auth-page.html") ? `export default ${JSON.stringify(readFileSync(id, "utf8"))}` : undefined) }],
  resolve: {
    alias: {
      "@": path.resolve(__dir, "src"),
      "@shared": path.resolve(__dir, "..", "shared"),
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    root: path.resolve(__dir),
    setupFiles: [path.resolve(__dir, "src/test/setup.ts")],
    include: [
      "src/**/*.test.{ts,tsx}",
      // Auth allowlist security suites that live outside client/src
      "../shared/fleet/authReturn.test.ts",
      "../shared/fleet/studioOrigins.test.ts",
      "../server/cors.test.ts",
      "../server/studioOriginsEnv.test.ts",
      "../server/authPageSanitize.test.ts",
      "../server/islandJwt.test.ts",
      "../workers/id-gateway/src/index.test.js",
      "../api/cdn-proxy.test.ts",
    ],
    css: false,
  },
});
