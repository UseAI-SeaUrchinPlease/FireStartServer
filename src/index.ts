// FireStart のリーダーボード
//   POST /runs  ランを 1 件登録する(REQUIRE_LOGIN が "true" なら、Google でログインして得た登録券が要る)
//               10 位以内に入らない記録と、同じ名前でそれより良い記録があるものは 409
//   GET  /runs  上位 10 件を返す(?season=1&env=main&mode=endless&limit=10)
//   /auth/*     Google でログイン(src/auth.ts)。REQUIRE_LOGIN が "true" のときだけ
//   /admin      管理者画面と管理用 API(src/admin.ts)。ADMIN_TOKEN が置かれているときだけ
// 許可した Origin からのブラウザのリクエストだけを受ける。仕様は README.md の「ステップ 1」「ステップ 2」。

import { handleAdmin } from "./admin";
import { finishLogin, logout, startLogin, userFromRequest } from "./auth";

export interface Env {
  DB: D1Database;
  REGISTER_LIMITER?: RateLimit;
  ALLOWED_ORIGINS: string;
  ALLOW_LOCALHOST: string;
  REQUIRE_LOGIN: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  AUTH_SECRET: string;
  PUBLIC_URL?: string;
  ADMIN_TOKEN?: string;
  ADMIN_LIMITER?: RateLimit;
}

const ENVS = ["main", "dev", "local"] as const;
type RunEnv = (typeof ENVS)[number];
const MODES = ["endless", "time_attack"] as const;
type RunMode = (typeof MODES)[number];

const RANK_ORDER: Record<RunMode, string> = {
  endless: "phase DESC, temperature DESC, created_at ASC, id ASC",
  time_attack: "time_ms ASC, created_at ASC, id ASC",
};

export const LIMITS = {
  nameMaxChars: 16,
  phaseMax: 999,
  temperatureMax: 1_000_000_000,
  timeMsMax: 24 * 60 * 60 * 1000,
  seasonMax: 9999,
  bodyMaxBytes: 2048,
  // 残すのも返すのも上位 10 件まで
  boardSize: 10,
  listDefault: 10,
  listMax: 10,
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const loginEnabled = env.REQUIRE_LOGIN === "true";

    // 管理者画面。ゲーム用の Origin の許可リストとは別に扱う
    if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      try {
        return await handleAdmin(request, env, url);
      } catch (e) {
        console.error(e);
        return new Response(JSON.stringify({ error: "internal" }), { status: 500 });
      }
    }

    if (url.pathname.startsWith("/auth/") && !loginEnabled) {
      return new Response("not found", { status: 404 });
    }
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
  mode: RunMode;
  name: string;
  phase: number;
  temperature: number;
  time_ms: number;
  cause: string;
  version: string;
  /** 盤面の seed。任意。送られなければ null */
  seed: number | null;
}

async function postRun(request: Request, env: Env, origin: string): Promise<Response> {
  let userId: number | null = null;
  if (env.REQUIRE_LOGIN === "true") {
    userId = await userFromRequest(request, env);
    if (userId === null) return json({ error: "login_required" }, 401);
  }
  if (env.REGISTER_LIMITER) {
    // 1 分に 3 件まで。ログインありならアカウントごと、なしなら IP ごとに数える
    const key = userId !== null ? `user:${userId}` : `ip:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`;
    const { success } = await env.REGISTER_LIMITER.limit({ key });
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

  // 10 位以内に入るか。同じ名前の記録は置き換わるので数えない。同点なら先に登録した方が上なので、同点も上に数える
  const timeAttack = run.mode === "time_attack";
  const above = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM runs
     WHERE season = ? AND env = ? AND mode = ? AND name <> ?
       AND (${timeAttack ? "time_ms <= ?" : "phase > ? OR (phase = ? AND temperature >= ?)"})`,
  )
    .bind(run.season, run.env, run.mode, run.name, ...(timeAttack ? [run.time_ms] : [run.phase, run.phase, run.temperature]))
    .first<{ n: number }>();
  if (above!.n >= LIMITS.boardSize) return json({ error: "not_top10" }, 409);

  // 同じ名前の記録があれば、今回の方が良いときだけ置き換える
  const createdAt = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO runs (season, env, mode, name, phase, temperature, time_ms, cause, version, seed, created_at, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (season, env, mode, name) DO UPDATE SET
       phase = excluded.phase, temperature = excluded.temperature, time_ms = excluded.time_ms,
       cause = excluded.cause, version = excluded.version, seed = excluded.seed, created_at = excluded.created_at, user_id = excluded.user_id
     WHERE ${timeAttack ? "excluded.time_ms < runs.time_ms" : "excluded.phase > runs.phase OR (excluded.phase = runs.phase AND excluded.temperature > runs.temperature)"}
     RETURNING id`,
  )
    .bind(run.season, run.env, run.mode, run.name, run.phase, run.temperature, run.time_ms, run.cause, run.version, run.seed, createdAt, userId)
    .first<{ id: number }>();
  if (!row) return json({ error: "not_personal_best" }, 409);
  const id = row.id;

  // 10 位より下に押し出された記録を消す
  await env.DB.prepare(
    `DELETE FROM runs WHERE id IN (
       SELECT id FROM runs WHERE season = ? AND env = ? AND mode = ?
       ORDER BY ${RANK_ORDER[run.mode]}
       LIMIT -1 OFFSET ?)`,
  )
    .bind(run.season, run.env, run.mode, LIMITS.boardSize)
    .run();

  // 登録したランの順位
  const rank = await env.DB.prepare(
    `SELECT rank FROM (
       SELECT id, ROW_NUMBER() OVER (ORDER BY ${RANK_ORDER[run.mode]}) AS rank FROM runs
       WHERE season = ? AND env = ? AND mode = ?
     ) WHERE id = ?`,
  )
    .bind(run.season, run.env, run.mode, id)
    .first<{ rank: number }>();

  if (!rank) return json({ error: "not_top10" }, 409);
  return json({ id, rank: rank.rank, env: run.env }, 201);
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
  const mode = b.mode === undefined ? "endless" : b.mode;
  if (typeof mode !== "string" || !(MODES as readonly string[]).includes(mode)) errors.push("mode");
  const phase = intIn("phase", mode === "time_attack" ? 10 : 0, LIMITS.phaseMax);
  const temperature = intIn("temperature", 0, LIMITS.temperatureMax);
  const time_ms = intIn("time_ms", mode === "time_attack" ? 1 : 0, LIMITS.timeMsMax);

  const runEnv = b.env;
  if (typeof runEnv !== "string" || !(ENVS as readonly string[]).includes(runEnv)) errors.push("env");

  const cause = b.cause;
  if (typeof cause !== "string" || !/^[a-z0-9_]{1,32}$/.test(cause)) errors.push("cause");

  const version = b.version;
  if (typeof version !== "string" || !/^[0-9A-Za-z._-]{1,40}$/.test(version)) errors.push("version");

  // seed は任意。あるときは安全な整数(JSON で丸めずに往復できる範囲)だけ受け付ける
  let seed: number | null = null;
  if (b.seed !== undefined && b.seed !== null) {
    if (typeof b.seed !== "number" || !Number.isSafeInteger(b.seed)) errors.push("seed");
    else seed = b.seed;
  }

  const name = normalizeName(b.name);
  if (name === null) errors.push("name");

  if (errors.length) return { errors };
  return {
    run: {
      season,
      env: runEnv as RunEnv,
      mode: mode as RunMode,
      name: name!,
      phase,
      temperature,
      time_ms,
      cause: cause as string,
      version: version as string,
      seed,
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
  const mode = p.get("mode") ?? "endless";
  const limit = Number(p.get("limit") ?? String(LIMITS.listDefault));
  if (!Number.isInteger(season) || season < 1 || season > LIMITS.seasonMax) return json({ error: "invalid", fields: ["season"] }, 400);
  if (!(ENVS as readonly string[]).includes(runEnv)) return json({ error: "invalid", fields: ["env"] }, 400);
  if (!(MODES as readonly string[]).includes(mode)) return json({ error: "invalid", fields: ["mode"] }, 400);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.listMax) return json({ error: "invalid", fields: ["limit"] }, 400);

  const { results } = await env.DB.prepare(
    `SELECT id, name, phase, temperature, time_ms, cause, version, created_at FROM runs
     WHERE season = ? AND env = ? AND mode = ?
     ORDER BY ${RANK_ORDER[mode as RunMode]}
     LIMIT ?`,
  )
    .bind(season, runEnv, mode, limit)
    .all();
  const runs = results.map((r, i) => ({ rank: i + 1, ...r }));
  return json({ season, env: runEnv, mode, runs });
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}
