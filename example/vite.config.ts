import { defineConfig } from "vite";

export default defineConfig({
  // The library is linked from the repo root, which has its own
  // node_modules/@capacitor/core; one copy must serve both.
  resolve: { dedupe: ["@capacitor/core"] },
  build: { target: "es2022" },
});
