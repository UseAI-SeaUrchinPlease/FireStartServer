// FireStart のリーダーボード
//   POST /runs  ランを 1 件登録する(Google でログインして得た登録券が要る)
//   GET  /runs  上位を返す(?season=1&env=main&limit=20)
//   /auth/*     Google でログイン(src/auth.ts)
// 許可した Origin からのブラウザのリクエストだけを受ける。仕様は README.md の「ステップ 1」「ステップ 2」。

import { finishLogin, logout, startLogin, userFromRequest } from "./auth";

export interface Env {
  DB: D1Database;
  REGISTER_LIMITER?: RateLimit;
  ALLOWED_ORIGINS: string;
  ALLOW_LOCALHOST: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  AUTH_SECRET: string;
  PUBLIC_URL?: string;
}

const ENVS = ["main", "dev", "local"] as const;
type RunEnv = (typeof ENVS)[number];

export const LIMITS = {
  nameMaxChars: 16,
  phaseMax: 999,
  temperatureMax: 1_000_000_000,
  timeMsMax: 24 * 60 * 60 * 1000,
  seasonMax: 9999,
  bodyMaxBytes: 2048,
  listDefault: 20,
  listMax: 100,
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // 小窓で開くページ。ページ遷移なので Origin ヘッダーは付かない
    if (request.method === "GET" && url.pathname === "/auth/google") {
      const from = url.searchParams.get("origin") ?? "";
      if (!isAllowedOrigin(from, env)) return new Response("forbidden origin", { status: 403 });
      return startLogin(request, env, from);
    }
    if (request.method === "GET" && url.pathname === "/auth/callback") {
      return finishLogin(request, env);
    }

    const origin = request.headers.get("Origin");
    if (!origin || !isAllowedOrigin(origin, env)) {
      return new Response("forbidden origin", { status: 403 });
    }
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    let res: Response;
    try {
      if (url.pathname === "/runs" && request.method === "POST") {
        res = await postRun(request, env, origin);
      } else if (url.pathname === "/runs" && request.method === "GET") {
        res = await getRuns(url, env);
      } else if (url.pathname === "/auth/logout" && request.method === "POST") {
        res = await logout(request, env);
      } else {
        res = json({ error: "not_found" }, 404);
      }
    } catch (e) {
      console.error(e);
      res = json({ error: "internal" }, 500);
    }
    for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
    return res;
  },
} satisfies ExportedHandler<Env>;

// ---- Origin と CORS ----

export function isAllowedOrigin(origin: string, env: Env): boolean {
  const list = env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean);
  if (list.includes(origin)) return true;
  return env.ALLOW_LOCALHOST === "true" && isLocalhost(origin);
}

function isLocalhost(origin: string): boolean {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1") && u.origin === origin;
}

function corsHeaders(origin: string): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

// ---- POST /runs ----

export interface RunInput {
  season: number;
  env: RunEnv;
  name: string;
  phase: number;
  temperature: number;
  time_ms: number;
  cause: string;
  version: string;
}

async function postRun(request: Request, env: Env, origin: string): Promise<Response> {
  const userId = await userFromRequest(request, env);
  if (userId === null) return json({ error: "login_required" }, 401);
  if (env.REGISTER_LIMITER) {
    // 同じアカウントから 1 分に 3 件まで
    const { success } = await env.REGISTER_LIMITER.limit({ key: `user:${userId}` });
    if (!success) return json({ error: "rate_limited" }, 429);
  }

  const text = await request.text();
  if (new TextEncoder().encode(text).length > LIMITS.bodyMaxBytes) {
    return json({ error: "too_large" }, 413);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const result = validateRun(body);
  if ("errors" in result) return json({ error: "invalid", fields: result.errors }, 400);
  const run = result.run;
  // localhost から送られた記録は、本番の板に混ぜない
  if (isLocalhost(origin)) run.env = "local";

  const createdAt = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO runs (season, env, name, phase, temperature, time_ms, cause, version, created_at, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(run.season, run.env, run.name, run.phase, run.temperature, run.time_ms, run.cause, run.version, createdAt, userId)
    .first<{ id: number }>();
  const id = row!.id;

  // 登録したランの順位(自分より上にある件数 + 1)
  const rank = await env.DB.prepare(
    `SELECT COUNT(*) + 1 AS rank FROM runs
     WHERE season = ? AND env = ?
       AND (phase > ?
         OR (phase = ? AND temperature > ?)
         OR (phase = ? AND temperature = ? AND (created_at < ? OR (created_at = ? AND id < ?))))`,
  )
    .bind(run.season, run.env, run.phase, run.phase, run.temperature, run.phase, run.temperature, createdAt, createdAt, id)
    .first<{ rank: number }>();

  return json({ id, rank: rank!.rank, env: run.env }, 201);
}

export function validateRun(body: unknown): { run: RunInput } | { errors: string[] } {
  const errors: string[] = [];
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { errors: ["body"] };
  const b = body as Record<string, unknown>;

  const intIn = (key: string, min: number, max: number) => {
    const v = b[key];
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) errors.push(key);
    return v as number;
  };
  const season = intIn("season", 1, LIMITS.seasonMax);
  const phase = intIn("phase", 0, LIMITS.phaseMax);
  const temperature = intIn("temperature", 0, LIMITS.temperatureMax);
  const time_ms = intIn("time_ms", 0, LIMITS.timeMsMax);

  const runEnv = b.env;
  if (typeof runEnv !== "string" || !(ENVS as readonly string[]).includes(runEnv)) errors.push("env");

  const cause = b.cause;
  if (typeof cause !== "string" || !/^[a-z0-9_]{1,32}$/.test(cause)) errors.push("cause");

  const version = b.version;
  if (typeof version !== "string" || !/^[0-9A-Za-z._-]{1,40}$/.test(version)) errors.push("version");

  const name = normalizeName(b.name);
  if (name === null) errors.push("name");

  if (errors.length) return { errors };
  return {
    run: {
      season,
      env: runEnv as RunEnv,
      name: name!,
      phase,
      temperature,
      time_ms,
      cause: cause as string,
      version: version as string,
    },
  };
}

// 前後の空白を除いて NFC にそろえる。1〜16 文字(コードポイント単位)。
// 改行・制御文字(Cc)と、ゼロ幅文字や向きの上書きなどの書式文字(Cf)は入れられない。
export function normalizeName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.normalize("NFC").trim();
  const len = Array.from(s).length;
  if (len < 1 || len > LIMITS.nameMaxChars) return null;
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(s)) return null;
  return s;
}

// ---- GET /runs ----

async function getRuns(url: URL, env: Env): Promise<Response> {
  const p = url.searchParams;
  const season = Number(p.get("season") ?? "1");
  const runEnv = p.get("env") ?? "main";
  const limit = Number(p.get("limit") ?? String(LIMITS.listDefault));
  if (!Number.isInteger(season) || season < 1 || season > LIMITS.seasonMax) return json({ error: "invalid", fields: ["season"] }, 400);
  if (!(ENVS as readonly string[]).includes(runEnv)) return json({ error: "invalid", fields: ["env"] }, 400);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.listMax) return json({ error: "invalid", fields: ["limit"] }, 400);

  const { results } = await env.DB.prepare(
    `SELECT id, name, phase, temperature, time_ms, cause, version, created_at FROM runs
     WHERE season = ? AND env = ?
     ORDER BY phase DESC, temperature DESC, created_at ASC, id ASC
     LIMIT ?`,
  )
    .bind(season, runEnv, limit)
    .all();
  const runs = results.map((r, i) => ({ rank: i + 1, ...r }));
  return json({ season, env: runEnv, runs });
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
