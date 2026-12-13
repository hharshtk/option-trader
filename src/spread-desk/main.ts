import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { acquireLock } from "../engine/lock.ts";
import { readJson } from "../engine/api/feed-routes.ts";
import { getParquetStore } from "../lib/db/parquet-store.ts";
import { isCommand } from "../lib/spread-desk.ts";
import { spreadToken } from "../lib/spread-token.ts";
import { createRunner, ledgerStore } from "./runner.ts";

const token = Buffer.from("Bearer " + spreadToken());
const directory = path.resolve(process.env.ENGINE_DATA_DIR || "data/engine");
const namespace = process.env.ENGINE_PORT === "3101" ? "dev" : "main";
const port = Number(process.env.SPREAD_PORT || (namespace === "dev" ? 3111 : 3110));
const unlock = acquireLock(path.join(directory, "spreads.lock"));
process.on("exit", unlock);
const runner = await createRunner(directory, ledgerStore(getParquetStore(), namespace));
await runner.step();

const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json");
  const reject = (code: number) => res.writeHead(code).end("{}");
  const auth = Buffer.from(req.headers.authorization ?? "");
  if (auth.length !== token.length || !timingSafeEqual(auth, token)) return reject(401);
  if (req.url !== "/paper-spreads") return reject(404);
  if (req.method === "POST") {
    const body = await readJson(req);
    if (!body || typeof body !== "object" || !("action" in body) || !isCommand(body.action)) return reject(400);
    if (!await runner.step(body.action)) return reject(503);
  } else if (req.method !== "GET") return reject(405);
  res.end(JSON.stringify(runner.status()));
});
server.listen(port, "127.0.0.1", () => console.log(`Paper spreads listening on 127.0.0.1:${port} (${namespace})`));
let running = true;
function stop() {
  running = false;
  server.close();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
while (running) {
  await wait(250);
  if (running) await runner.step();
}
await runner.close();
