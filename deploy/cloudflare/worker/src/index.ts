// The Context showcase Worker. Static files (the page and its graph data) are served by Cloudflare without running
// this code and never wake the container. Only typed questions (/api/ask) and agents' MCP calls (/mcp) reach the
// container, through one Durable Object that starts it on demand and lets it sleep after a quiet spell.
//
// Typed questions need a taffeeai.com login: the Worker asks the website whether the visitor's session cookie is a
// signed-in, active account. The cookie is __Host-, so this only works where the page is served from taffeeai.com.
// One question a minute per account. Saved answers on the page are static and open to everyone.
//
// Cost guards: one container instance only (a single named Durable Object), the smallest size that fits, sleep after
// SLEEP_AFTER_MS, logged-in questions only, MCP calls refused here unless the website says their token is valid, and a daily cap on
// how long the container may be awake (DAILY_AWAKE_MINUTES); past it, questions are refused until the next UTC day.
import { DurableObject } from "cloudflare:workers";

interface Env {
  CONTEXT: DurableObjectNamespace<ContextBox>;
  ASSETS: Fetcher;
  ASK_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
  MCP_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
  MCP_CHECK_KEY_CONTEXT?: string; // secret, shared with the website: lets this Worker ask whether a token hash is valid
  WORKER_KEY?: string; // secret: the Worker's own key to the container, which only the Worker can reach
  TOKEN_CHECK_URL?: string; // default https://taffeeai.com/api/tokens/check (set only for tests)
  ACCOUNT_URL?: string; // the website's GET /api/account; default https://taffeeai.com/api/account (set only for tests)
  DAILY_AWAKE_MINUTES?: string;
}

const PORT = 8080;
const SLEEP_AFTER_MS = 5 * 60 * 1000;
// 1 vCPU starts about twice as fast as 0.5 (measured: about 1 minute against 2.5). CPU is billed only while busy, so
// the cost of the larger size is mostly the extra memory, and Cloudflare asks for at least 3 GiB per vCPU.
const INSTANCE = { vcpu: 1, memoryMib: 3072, diskMb: 8000 };
const MAX_BODY = 4096;
const MCP_PATH = "/mcp/context";
// MCP_LIMIT in wrangler.jsonc: 60 requests a minute per account. The wording is the website's, so every limit on
// the hosted preview reads the same; the container gets it too, for its own 30 tool calls a minute per account.
const PREVIEW_LIMIT_MESSAGE = "You've reached the limit on the hosted preview. To keep going, download Taffee and install it in your own environment (https://github.com/taffee-ai/taffee-core), or contact us at contact@taffeeai.com to see how Taffee can accelerate and bootstrap your AI project.";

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
      env: { WORKER_KEY: this.env.WORKER_KEY ?? "", RATE_LIMIT_MESSAGE: PREVIEW_LIMIT_MESSAGE },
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

// The website's login. The Worker never holds the website's session secret: it forwards only the session cookie to the
// website's own GET /api/account and reads the JSON. That also refuses disabled accounts at once (the website checks
// its database). Nothing else from that response is passed on, least of all its Set-Cookie.
const SESSION_COOKIE = /(?:^|;\s*)(__Host-taffee_session=[^;]+)/;
type Login = { account: string } | { refused: Response };

async function checkLogin(request: Request, env: Env): Promise<Login> {
  const loginNeeded = { refused: json(401, { error: "Log in to ask your own question.", login: true }) };
  const unavailable = { refused: json(503, { error: "Can't check your login right now; try again shortly." }) };
  const m = (request.headers.get("cookie") ?? "").match(SESSION_COOKIE);
  if (!m) return loginNeeded;
  let body: any;
  try {
    const r = await fetch(env.ACCOUNT_URL ?? "https://taffeeai.com/api/account",
      { headers: { cookie: m[1], accept: "application/json" }, cf: { cacheTtl: 0 } } as RequestInit);
    if (!r.ok) return unavailable;
    body = await r.json();
  } catch {
    return unavailable;
  }
  const email = body?.ok && body.signedIn && typeof body.account?.email === "string" ? body.account.email : "";
  if (!email) return body?.ok ? loginNeeded : unavailable;
  // The rate-limit key is a hash, so no email is kept by the limiter. Never log the email or the cookie.
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email.toLowerCase()));
  return { account: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("") };
}

// Agents' MCP tokens are issued by the website (taffeeai.com/account) and last 10 minutes at most. The Worker sends only
// the token's SHA-256 to the website's POST /api/tokens/check with its own check key, caches the answer for the
// cacheSeconds it gives (at most 60), and never logs the token or its hash. The container is then called with the
// Worker's own key and the account as the caller, so sessions and the container's limit follow the account.
const TOKEN = /^tfe_[A-Za-z0-9_-]{43}$/;
type TokenCheck = { valid: true; account: number; token: string } | { valid: false };
const checked = new Map<string, { at: number; until: number; answer: TokenCheck }>();

async function checkToken(request: Request, env: Env): Promise<{ ok: TokenCheck & { valid: true } } | { refused: Response }> {
  const expired = { refused: new Response("token missing, expired or revoked; create a new one at https://taffeeai.com/account\n",
    { status: 401, headers: { "www-authenticate": "Bearer", "content-type": "text/plain" } }) };
  const unavailable = { refused: json(503, { error: "Can't check the token right now; try again shortly." }) };
  const got = request.headers.get("authorization") ?? "";
  const token = got.toLowerCase().startsWith("bearer ") ? got.slice(7).trim() : "";
  if (!TOKEN.test(token)) return expired; // junk is refused without calling anything
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");

  const now = Date.now();
  let hit = checked.get(hash);
  if (!hit || hit.until <= now) {
    const key = env.MCP_CHECK_KEY_CONTEXT ?? "";
    if (key.length < 32) { console.error("MCP_CHECK_KEY_CONTEXT is not set"); return unavailable; }
    let r: Response, body: any;
    try {
      r = await fetch(env.TOKEN_CHECK_URL ?? "https://taffeeai.com/api/tokens/check", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ service: "context", hash }),
      });
      body = r.ok ? await r.json() : null;
    } catch {
      return unavailable;
    }
    if (r.status === 401) { console.error("ALERT the website refused our token check key (MCP_CHECK_KEY_CONTEXT)"); return unavailable; }
    if (!r.ok || typeof body?.valid !== "boolean") return unavailable;
    const answer: TokenCheck = body.valid && Number.isInteger(body.account) && typeof body.token === "string"
      ? { valid: true, account: body.account, token: body.token } : { valid: false };
    const seconds = answer.valid ? Math.min(60, Math.max(0, Number(body.cacheSeconds) || 0)) : 60;
    hit = { at: now, until: now + seconds * 1000, answer };
    if (checked.size >= 5000) checked.delete(checked.keys().next().value!);
    checked.set(hash, hit);
  }
  return hit.answer.valid ? { ok: hit.answer } : expired;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const box = () => env.CONTEXT.getByName("context");

    if (url.pathname === "/api/ask") {
      if (request.method !== "POST") return json(405, { error: "POST a question" });
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) return json(403, { error: "ask from the page" });
      const text = await request.text();
      if (text.length > MAX_BODY) return json(413, { error: "request too large" });
      let body: any;
      try { body = JSON.parse(text); } catch { return json(400, { error: "send JSON" }); }
      const q = typeof body?.question === "string" ? body.question.trim() : "";
      const repoOk = body?.scope === "all" || /^[A-Za-z0-9._-]{1,100}$/.test(String(body?.repo ?? ""));
      if (!repoOk || q.length < 3 || q.length > 300) {
        return json(400, { error: "a repository and a question of 3 to 300 characters are needed" });
      }
      // Only well-formed questions reach the website's login check, and only logged-in ones reach the limiter.
      const login = await checkLogin(request, env);
      if ("refused" in login) return login.refused;
      if (!(await env.ASK_LIMIT.limit({ key: `account:${login.account}` })).success) {
        return json(429, { error: "One question a minute: try again shortly." });
      }
      return box().fetch(new Request("http://container/api/ask", { method: "POST", body: text, headers: { "content-type": "application/json" } }));
    }

    // MCP for agents at /mcp/context (taffeeai.com/mcp/context); the container serves it at /mcp.
    if (url.pathname === MCP_PATH || url.pathname.startsWith(`${MCP_PATH}/`)) {
      const check = await checkToken(request, env);
      if ("refused" in check) return check.refused; // never wakes the container
      // Keyed by account, so creating more tokens does not raise the limit. Log the token id only, never the token.
      if (!(await env.MCP_LIMIT.limit({ key: `acct-${check.ok.account}` })).success) {
        console.log(`MCP limit reached: account ${check.ok.account}, token ${check.ok.token}`);
        return json(429, { error: PREVIEW_LIMIT_MESSAGE });
      }
      const workerKey = env.WORKER_KEY ?? "";
      if (workerKey.length < 32) { console.error("WORKER_KEY is not set"); return json(503, { error: "MCP is not configured." }); }
      const headers = new Headers(request.headers);
      headers.delete("cookie");
      headers.set("authorization", `Bearer ${workerKey}`);
      headers.set("x-taffee-caller", `acct-${check.ok.account}`);
      const inner = new URL(request.url);
      inner.pathname = "/mcp" + url.pathname.slice(MCP_PATH.length);
      return box().fetch(new Request(inner.toString(), { method: request.method, headers, body: request.body }));
    }

    if (url.pathname === "/") return Response.redirect(new URL("/context-graph", url).toString(), 302);
    return env.ASSETS.fetch(request);
  },
};
