import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [react()],
  server: {
    // `vp dev` proxies the API to a locally running server (pnpm demo).
    proxy: { "/api": "http://localhost:8080", "/healthz": "http://localhost:8080" },
  },
  build: { outDir: "dist", sourcemap: true },
});
