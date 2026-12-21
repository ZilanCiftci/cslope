/**
 * The evaluation's own vitest config (run.ts starts it): the renderer
 * tests' environment, jsdom and the engine, for eval.run.ts only.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { base64Import } from "../../vite.config";

export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  plugins: [base64Import(), react()],
  test: {
    globals: true,
    environment: "jsdom",
    server: { deps: { inline: [/\?base64$/] } },
    setupFiles: ["./vitest.engine-setup.ts", "./src/test/setup.ts"],
    include: ["tools/assistant-eval/eval.run.ts"],
    testTimeout: 24 * 60 * 60 * 1000,
    // The run's progress and table go to the terminal as they come.
    silent: false,
  },
});
