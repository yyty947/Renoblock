import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const DAEMON_URL = process.env.RENOBLOCK_DAEMON_URL || "http://127.0.0.1:19417";

export default defineConfig({
  plugins: [react()],
  base: "/",
  server: {
    host: "127.0.0.1",
    port: 4173,
    strictPort: true,
    proxy: {
      "/api": {
        target: DAEMON_URL,
        changeOrigin: true,
      },
      "/health": {
        target: DAEMON_URL,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks: {
          "vendor-fluent": ["@fluentui/react-components", "@fluentui/react-icons", "@fluentui/react-motion"],
        },
      },
    },
  },
});
