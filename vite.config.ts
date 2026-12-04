import { defineConfig } from "vite-plus";

export default defineConfig({
  fmt: {
    printWidth: 80,
    sortPackageJson: false,
    ignorePatterns: ["pnpm-lock.yaml", "fixtures/", "dist/", "reports/"],
  },
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    pool: "threads",
    // Full API catalogs are expensive; bound contention for reliable deadlines.
    maxWorkers: 2,
  },
});
