import { createHmac } from "node:crypto";

// Only the web server and the worker need this derived credential.
export function spreadToken() {
  const key = process.env.ENGINE_TOKEN?.trim();
  if (!key || key.length < 32) throw new Error("Set ENGINE_TOKEN to at least 32 characters.");
  return createHmac("sha256", key).update("paper-spreads-v1").digest("hex");
}
