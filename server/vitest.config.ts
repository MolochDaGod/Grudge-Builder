import { defineConfig } from "vitest/config";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));

/** Node-only tests for fail-closed auth/mint gates. Does not load the root Vite app config. */
export default defineConfig({
  root,
  resolve: { alias: { "@shared": resolve(root, "../shared") } },
  // The id gateway imports the sign-in page as text, the way Wrangler does
  plugins: [{ name: "html-text", enforce: "pre", load: (id: string) => (id.endsWith(".html") ? `export default ${JSON.stringify(readFileSync(id, "utf8"))}` : undefined) }],
  test: {
    environment: "node",
    include: ["failClosed*.test.ts", "*.failClosed.test.ts", "authPageSanitize.test.ts", "../workers/id-gateway/src/*.test.js"],
  },
});
