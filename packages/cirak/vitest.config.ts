import { defineConfig } from "vitest/config";

// The suites start many git processes, so a test's time follows how busy the machine is: one that takes 2 s alone passes
// vitest's own 5 s limit while other lanes run their checks. Hence few workers (this is for an 8-core Mac) and a limit
// that only a test that hangs reaches.
// Set here, not by an environment variable: çırak's check on a PR runs with a clean environment.
export default defineConfig({ test: { maxWorkers: 3, testTimeout: 30_000 } });
