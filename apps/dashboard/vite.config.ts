import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const proxyPort = process.env.PROXY_PORT ?? "4021";

export default defineConfig({
  plugins: [react()],
  server: {
    port: Number(process.env.DASHBOARD_PORT ?? 5173),
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${proxyPort}`,
        changeOrigin: true,
      },
    },
  },
});
