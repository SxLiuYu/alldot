#!/usr/bin/env node
import { createServer } from "node:http";

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const port = Number(arg("--port", process.env.PORT || 0));
const name = arg("--name", "fixture");
const server = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, name, pid: process.pid }));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(`${name} listening ${typeof address === "object" && address ? address.port : port}`);
});
let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
