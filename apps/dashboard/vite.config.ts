import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const proxyPort = process.env.PROXY_PORT ?? "4021";
const controlToken = process.env.ORBITGUARD_CONTROL_TOKEN ?? "";

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: Number(process.env.DASHBOARD_PORT ?? 5173),
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${proxyPort}`,
        changeOrigin: true,
        headers: controlToken ? { Authorization: `Bearer ${controlToken}` } : undefined,
      },
    },
  },
});
