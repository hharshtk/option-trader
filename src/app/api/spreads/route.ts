import { connection } from "next/server";
import { isSignedIn } from "@/lib/auth";
import { isCommand, type Command } from "@/lib/spread-desk";
import { spreadToken } from "@/lib/spread-token";

async function worker(action?: Command) {
  const port = process.env.SPREAD_PORT || (process.env.ENGINE_PORT === "3101" ? 3111 : 3110);
  const url = process.env.SPREAD_URL?.trim() || `http://127.0.0.1:${port}`;
  try {
    const response = await fetch(new URL("/paper-spreads", url), {
      method: action ? "POST" : "GET",
      headers: { Authorization: "Bearer " + spreadToken(), "Content-Type": "application/json" },
      body: action ? JSON.stringify({ action }) : undefined,
      redirect: "error", signal: AbortSignal.timeout(5000), cache: "no-store",
    });
    if (response.ok) return Response.json(await response.json(), { headers: { "Cache-Control": "no-store" } });
  } catch {
    // Keep credentials, network errors and the worker address off the client.
  }
  return Response.json({ error: "Paper worker unavailable. Check the service and its connection." }, { status: 503 });
}

export async function GET() {
  await connection();
  if (!(await isSignedIn())) return Response.json({}, { status: 401 });
  return worker();
}

export async function POST(request: Request) {
  if (!(await isSignedIn())) return Response.json({}, { status: 401 });
  const origin = request.headers.get("origin");
  if (!origin || !URL.canParse(origin) || new URL(origin).host !== request.headers.get("host") ||
      request.headers.get("sec-fetch-site") !== "same-origin" ||
      !request.headers.get("content-type")?.startsWith("application/json")) return Response.json({}, { status: 403 });
  const body = await request.json().catch(() => null);
  if (!isCommand(body?.action)) return Response.json({}, { status: 400 });
  return worker(body.action);
}
