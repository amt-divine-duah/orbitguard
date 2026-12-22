import { createServer } from "node:http";

const PORT = Number(process.env.DEMO_API_PORT ?? 4020);

const server = createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.url === "/health") {
    res.writeHead(200);
    res.end(JSON.stringify({ status: "ok", service: "@orbitguard/demo-api" }));
    return;
  }
  res.writeHead(404);
  res.end(JSON.stringify({ error: "Not found" }));
});

if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => {
    console.log(`@orbitguard/demo-api listening on http://127.0.0.1:${PORT}`);
  });
}
