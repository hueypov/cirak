import { defineConfig } from "vitest/config";

// The suites start many git processes. More workers than this on an 8-core Mac pushes tests past their 5 s limit.
// Set here, not by an environment variable: çırak's check on a PR runs with a clean environment.
export default defineConfig({ test: { maxWorkers: 3 } });
