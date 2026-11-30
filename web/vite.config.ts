import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "/",
  plugins: [react()],
  build: {
    outDir: "../public",
    emptyOutDir: true,
    assetsDir: "ui/assets",
    sourcemap: false,
    rollupOptions: {
      output: {
        entryFileNames: "ui/assets/index-[hash].js",
        chunkFileNames: "ui/assets/chunk-[name]-[hash].js",
        assetFileNames: "ui/assets/[name]-[hash][extname]",
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/v1": "http://127.0.0.1:8787",
      "/health": "http://127.0.0.1:8787",
      "/ready": "http://127.0.0.1:8787",
      "/oauth": "http://127.0.0.1:8787",
      "/mcp": "http://127.0.0.1:8787",
    },
  },
});
