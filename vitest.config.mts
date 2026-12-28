import react from "@vitejs/plugin-react";
import { basename } from "node:path";
import { defineConfig } from "vitest/config";

// Next turns an imported PNG into an object with a hashed `src`; Vite would
// hand back a bare URL string. Tests get Next's shape, without the hash.
const nextStaticImages = {
  name: "next-static-images",
  enforce: "pre" as const,
  load(id: string) {
    if (!id.endsWith(".png")) return null;
    const src = `/_next/static/media/${basename(id)}`;
    return `export default ${JSON.stringify({ src, height: 48, width: 48 })};`;
  }
};

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [nextStaticImages, react()],
        test: {
          maxWorkers: 2,
          include: [
            "apps/**/src/**/*.test.{ts,tsx}",
            "packages/**/src/**/*.test.ts",
            "scripts/**/*.test.mts",
            "tests/unit/**/*.test.ts",
            "tests/e2e/support/**/*.test.ts"
          ],
          name: "unit"
        }
      },
      {
        test: {
          // Files run in parallel: each starts its own PostgreSQL container in
          // beforeAll and each runs in its own process, so they share neither
          // a database nor process.env. Tests within a file still run in order.
          // vitest's default of one worker fewer than the vCPUs, three on CI,
          // is deliberate: the runner is CPU-bound with each file's PostgreSQL
          // alongside, and four workers measured 10s slower (#649).
          include: ["tests/integration/**/*.test.ts"],
          // Fails a test whose client is given overlapping queries.
          setupFiles: ["tests/integration/overlapping-queries.ts"],
          name: "integration",
          testTimeout: 30_000,
          hookTimeout: 60_000
        }
      }
    ]
  }
});
