// The Context showcase Worker. Static files (the page and its graph data) are served by Cloudflare without running
// this code and never wake the container. Only typed questions (/api/ask) and agents' MCP calls (/mcp) reach the
// container, through one Durable Object that starts it on demand and lets it sleep after a quiet spell.
//
// Cost guards: one container instance only (a single named Durable Object), the smallest size that fits, sleep after
// SLEEP_AFTER_MS, a per-visitor question limit, MCP calls refused here unless their token is valid, and a daily cap on
// how long the container may be awake (DAILY_AWAKE_MINUTES); past it, questions are refused until the next UTC day.
import { DurableObject } from "cloudflare:workers";

interface Env {
  CONTEXT: DurableObjectNamespace<ContextBox>;
  ASSETS: Fetcher;
  ASK_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
  MCP_TOKENS?: string; // secret: "name:token,name:token", the same form the MCP server reads
  DAILY_AWAKE_MINUTES?: string;
}

const PORT = 8080;
const SLEEP_AFTER_MS = 5 * 60 * 1000;
// 1 vCPU starts about twice as fast as 0.5 (measured: about 1 minute against 2.5). CPU is billed only while busy, so
// the cost of the larger size is mostly the extra memory, and Cloudflare asks for at least 3 GiB per vCPU.
const INSTANCE = { vcpu: 1, memoryMib: 3072, diskMb: 8000 };
const MAX_BODY = 4096;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export class ContextBox extends DurableObject<Env> {
  private starting: Promise<void> | null = null;

  async fetch(request: Request): Promise<Response> {
    const container = (this.ctx as any).container;
    if (!container.running) {
      const refused = await this.closeSessionAndCheckBudget();
      if (refused) return refused;
      this.starting ??= this.start(container).finally(() => (this.starting = null));
      await this.starting;
    }
    await this.ctx.storage.put("lastActive", Date.now());
    // The container speaks plain HTTP: keep the path, query, method, headers and body, drop the public https origin.
    const url = new URL(request.url);
    const inner = new Request(`http://container${url.pathname}${url.search}`, request);
    // The port opens a few seconds after start; the front then holds the request until Neo4j is ready.
    for (let i = 0; ; i++) {
      try {
        return await container.getTcpPort(PORT).fetch(inner.clone());
      } catch (e) {
        if (i % 20 === 0) console.log(`waiting for the container's port (${i}): ${e}`);
        if (i >= 240) return json(503, { error: "Context did not start in time; try again." });
        await (globalThis as any).scheduler.wait(500);
      }
    }
  }

  private async start(container: any): Promise<void> {
    container.start({
      image: container.images.base,
      instance: INSTANCE,
      enableInternet: false, // everything it needs is in the image
      env: { MCP_TOKENS: this.env.MCP_TOKENS ?? "" },
    });
    await container.setInactivityTimeout(SLEEP_AFTER_MS);
    const now = Date.now();
    await this.ctx.storage.put({ sessionStart: now, lastActive: now });
  }

  // Called when the container is not running: add the last session's awake time to today's total, then refuse if
  // today's total has reached the cap. A session is counted until its last request plus the sleep timeout.
  private async closeSessionAndCheckBudget(): Promise<Response | null> {
    const s = this.ctx.storage;
    const today = new Date().toISOString().slice(0, 10);
    let [day, awakeMs, sessionStart, lastActive] = await Promise.all([
      s.get<string>("day"), s.get<number>("awakeMs"), s.get<number>("sessionStart"), s.get<number>("lastActive")]);
    if (day !== today) { day = today; awakeMs = 0; }
    if (sessionStart) {
      awakeMs = (awakeMs ?? 0) + Math.max(0, Math.min(Date.now(), (lastActive ?? sessionStart) + SLEEP_AFTER_MS) - sessionStart);
      await s.delete("sessionStart");
    }
    await s.put({ day, awakeMs: awakeMs ?? 0 });
    const capMs = Number(this.env.DAILY_AWAKE_MINUTES ?? "240") * 60 * 1000;
    if ((awakeMs ?? 0) >= capMs) {
      return json(503, { error: "Typed questions are resting for today (the daily limit is reached). The graphs, sequences and saved answers still work; try again tomorrow." });
    }
    return null;
  }
}

function bearerOk(request: Request, env: Env): boolean {
  const got = request.headers.get("authorization") ?? "";
  const supplied = got.toLowerCase().startsWith("bearer ") ? got.slice(7).trim() : "";
  if (!supplied) return false;
  let ok = false;
  for (const pair of (env.MCP_TOKENS ?? "").split(",")) {
    const token = pair.slice(pair.indexOf(":") + 1).trim();
    if (token && token.length === supplied.length) {
      let diff = 0;
      for (let i = 0; i < token.length; i++) diff |= token.charCodeAt(i) ^ supplied.charCodeAt(i);
      if (diff === 0) ok = true;
    }
  }
  return ok;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const box = () => env.CONTEXT.getByName("context");

    if (url.pathname === "/api/ask") {
      if (request.method !== "POST") return json(405, { error: "POST a question" });
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      if (!(await env.ASK_LIMIT.limit({ key: ip })).success) {
        return json(429, { error: "Too many questions this minute; try again shortly." });
      }
      const text = await request.text();
      if (text.length > MAX_BODY) return json(413, { error: "request too large" });
      let body: any;
      try { body = JSON.parse(text); } catch { return json(400, { error: "send JSON" }); }
      const q = typeof body?.question === "string" ? body.question.trim() : "";
      const repoOk = body?.scope === "all" || /^[A-Za-z0-9._-]{1,100}$/.test(String(body?.repo ?? ""));
      if (!repoOk || q.length < 3 || q.length > 300) {
        return json(400, { error: "a repository and a question of 3 to 300 characters are needed" });
      }
      return box().fetch(new Request("http://container/api/ask", { method: "POST", body: text, headers: { "content-type": "application/json" } }));
    }

    if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
      if (!bearerOk(request, env)) return new Response("unauthorized", { status: 401 }); // never wakes the container
      return box().fetch(request);
    }

    if (url.pathname === "/") return Response.redirect(new URL("/context-graph", url).toString(), 302);
    return env.ASSETS.fetch(request);
  },
};
