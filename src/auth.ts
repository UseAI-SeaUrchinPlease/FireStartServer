// Google でログイン(ステップ 2)
//   GET  /auth/google?origin=…  小窓で開く。Google の同意画面へ送る
//   GET  /auth/callback          Google から戻る。登録券を作り、postMessage で開いたページに渡して閉じる
//   POST /auth/logout            登録券を無効にする(Authorization: Bearer …)
// 仕様は README.md の「ステップ 2」。

import type { Env } from "./index";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

const FLOW_COOKIE = "fs_auth";
const FLOW_TTL_MS = 10 * 60 * 1000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface FlowState {
  state: string;
  verifier: string;
  nonce: string;
  origin: string;
  exp: number;
}

// ---- /auth/google ----

// 外から見た Worker の URL。Tailscale などの中継を通すときは PUBLIC_URL で上書きする
function publicBase(request: Request, env: Env): URL {
  return new URL(env.PUBLIC_URL || new URL(request.url).origin);
}

export async function startLogin(request: Request, env: Env, origin: string): Promise<Response> {
  const url = publicBase(request, env);
  const flow: FlowState = {
    state: randomToken(16),
    verifier: randomToken(32),
    nonce: randomToken(16),
    origin,
    exp: Date.now() + FLOW_TTL_MS,
  };
  const google = new URL(GOOGLE_AUTH_URL);
  google.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: `${url.origin}/auth/callback`,
    response_type: "code",
    scope: "openid",
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: await sha256b64url(flow.verifier),
    code_challenge_method: "S256",
    // 共有の端末で前の人のアカウントのまま進まないよう、毎回アカウントを選ばせる
    prompt: "select_account",
  }).toString();

  const res = new Response(null, { status: 302, headers: { Location: google.toString(), "Cache-Control": "no-store" } });
  res.headers.append("Set-Cookie", flowCookie(await sign(JSON.stringify(flow), env), url, FLOW_TTL_MS / 1000));
  return res;
}

// ---- /auth/callback ----

export async function finishLogin(request: Request, env: Env): Promise<Response> {
  const url = publicBase(request, env);
  const p = new URL(request.url).searchParams;
  const flow = await readFlowCookie(request, env);
  const clear = flowCookie("", url, 0);
  // origin が分からないと結果を渡せないので、その場合は画面に出すだけ
  if (!flow) return resultPage(null, { error: "session_expired" }, clear);

  const fail = (error: string) => resultPage(flow.origin, { error }, clear);
  if (p.get("error")) return fail(p.get("error") === "access_denied" ? "cancelled" : "google_error");
  if (!p.get("code") || p.get("state") !== flow.state) return fail("invalid_state");

  const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: p.get("code")!,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: `${url.origin}/auth/callback`,
      grant_type: "authorization_code",
      code_verifier: flow.verifier,
    }),
  });
  if (!tokenRes.ok) {
    console.error("token exchange failed", tokenRes.status, await tokenRes.text());
    return fail("google_error");
  }
  const { id_token } = (await tokenRes.json()) as { id_token?: string };
  // Google のトークンエンドポイントから TLS で直接受け取ったので、署名の確認は省き、中身を確かめる(OIDC Core 3.1.3.7)
  const claims = id_token ? decodeJwtPayload(id_token) : null;
  if (
    !claims ||
    typeof claims.sub !== "string" ||
    !GOOGLE_ISSUERS.includes(claims.iss as string) ||
    claims.aud !== env.GOOGLE_CLIENT_ID ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 < Date.now() ||
    claims.nonce !== flow.nonce
  ) {
    return fail("invalid_token");
  }

  const now = Date.now();
  const user = await env.DB.prepare(
    `INSERT INTO users (google_sub, created_at) VALUES (?, ?)
     ON CONFLICT (google_sub) DO UPDATE SET google_sub = excluded.google_sub
     RETURNING id`,
  )
    .bind(claims.sub, now)
    .first<{ id: number }>();
  const token = randomToken(32);
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare(`INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)`)
    .bind(await sha256b64url(token), user!.id, now, expiresAt)
    .run();

  return resultPage(flow.origin, { token, expires_at: expiresAt }, clear);
}

// ---- 登録券の確かめと取り消し ----

export async function userFromRequest(request: Request, env: Env): Promise<number | null> {
  const token = bearer(request);
  if (!token) return null;
  const row = await env.DB.prepare(`SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?`)
    .bind(await sha256b64url(token), Date.now())
    .first<{ user_id: number }>();
  return row?.user_id ?? null;
}

export async function logout(request: Request, env: Env): Promise<Response> {
  const token = bearer(request);
  if (token) await env.DB.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(await sha256b64url(token)).run();
  return new Response(null, { status: 204 });
}

function bearer(request: Request): string | null {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(request.headers.get("Authorization") ?? "");
  return m ? m[1] : null;
}

// ---- 小窓に返す HTML ----

const MESSAGES: Record<string, string> = {
  ok: "ログインしました。この窓は閉じてかまいません。",
  cancelled: "ログインを取りやめました。この窓を閉じて、ゲームに戻ってください。",
  session_expired: "時間が経ちすぎたか、別の窓で始めたログインです。この窓を閉じて、ゲームからやり直してください。",
  default: "ログインできませんでした。この窓を閉じて、ゲームからやり直してください。",
};

function resultPage(origin: string | null, payload: Record<string, unknown>, cookie: string): Response {
  const scriptNonce = randomToken(16);
  const message = { type: "firestart-auth", ...payload };
  const text = MESSAGES[(payload.error as string) ?? "ok"] ?? MESSAGES.default;
  // JSON を <script> に埋めるので、< を逃がして </script> で抜けられないようにする
  const data = JSON.stringify({ origin, message }).replace(/</g, "\\u003c");
  const html = `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>FireStart ログイン</title>
<style>body{font-family:system-ui,sans-serif;background:#17120f;color:#f3e9df;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px;text-align:center}</style>
</head><body><p id="msg">${escapeHtml(text)}</p>
<script nonce="${scriptNonce}">
(function () {
  var d = ${data};
  if (d.origin && window.opener) {
    window.opener.postMessage(d.message, d.origin);
    window.close();
  } else if (d.origin) {
    document.getElementById("msg").textContent = "ゲームの画面が見つかりませんでした。この窓を閉じて、ゲームからやり直してください。";
  }
})();
</script></body></html>`;
  const res = new Response(html, {
    status: payload.error ? 400 : 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}'`,
      "Referrer-Policy": "no-referrer",
    },
  });
  res.headers.append("Set-Cookie", cookie);
  return res;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

// ---- ログイン途中の状態(署名付きの短命 Cookie) ----

function flowCookie(value: string, url: URL, maxAge: number): string {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `${FLOW_COOKIE}=${value}; Path=/auth; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

async function readFlowCookie(request: Request, env: Env): Promise<FlowState | null> {
  const raw = (request.headers.get("Cookie") ?? "")
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${FLOW_COOKIE}=`))
    ?.slice(FLOW_COOKIE.length + 1);
  if (!raw) return null;
  const json = await verify(raw, env);
  if (!json) return null;
  try {
    const flow = JSON.parse(json) as FlowState;
    return flow.exp > Date.now() ? flow : null;
  } catch {
    return null;
  }
}

async function hmacKey(env: Env): Promise<CryptoKey> {
  if (!env.AUTH_SECRET || env.AUTH_SECRET.length < 32) throw new Error("AUTH_SECRET is not set");
  return crypto.subtle.importKey("raw", new TextEncoder().encode(env.AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

async function sign(value: string, env: Env): Promise<string> {
  const body = b64url(new TextEncoder().encode(value));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env), new TextEncoder().encode(body));
  return `${body}.${b64url(new Uint8Array(sig))}`;
}

async function verify(signed: string, env: Env): Promise<string | null> {
  const [body, sig] = signed.split(".");
  if (!body || !sig) return null;
  let sigBytes: Uint8Array;
  try {
    sigBytes = fromB64url(sig);
  } catch {
    return null;
  }
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), sigBytes, new TextEncoder().encode(body));
  return ok ? new TextDecoder().decode(fromB64url(body)) : null;
}

// ---- 小物 ----

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  try {
    return JSON.parse(new TextDecoder().decode(fromB64url(jwt.split(".")[1])));
  } catch {
    return null;
  }
}

function randomToken(bytes: number): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function sha256b64url(s: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
