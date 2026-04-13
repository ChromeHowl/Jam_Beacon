/**
 * ChromeHowl Jam Beacon Backend
 * Copyright (c) 2026 ChromeHowl
 * 
 * All Rights Reserved.
 *
 * This file is licensed for use only with the official ChromeHowl Jam Beacon system.
 * Unauthorized use, modification, or distribution is strictly prohibited.
 */

const SPOTIFY_AUTHORIZE = "https://accounts.spotify.com/authorize";
const SPOTIFY_TOKEN = "https://accounts.spotify.com/api/token";
const SPOTIFY_API = "https://api.spotify.com/v1";

const NOW_CACHE_TTL_SEC = 10;
const LAST_GOOD_TTL_SEC = 3600;
const RL_FALLBACK_SEC = 30;
const RL_MAX_SEC = 600;
const PRODUCT_REFRESH_SEC = 600;
const LOGIN_COOLDOWN_SEC = 300;
const LOGIN_CACHE_TTL_SEC = 600;

// Minimal scopes for your feature set
const SCOPES = [
  "user-read-currently-playing",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-private"
].join(" ");

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...extraHeaders
    }
  });
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" }
  });
}

function redirect(url, status = 302) {
  return new Response(null, { status, headers: { location: url } });
}

function randHex(bytesLen = 16) {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(16).padStart(2, "0")).join("");
}

function nowUnix() {
  return Math.floor(Date.now() / 1000);
}

function clampInt(v, lo, hi) {
  if (Number.isNaN(v)) return lo;
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function basicAuth(clientId, clientSecret) {
  return "Basic " + btoa(`${clientId}:${clientSecret}`);
}

function configured(env) {
  return !!(
    env.SPOTIFY_CLIENT_ID &&
    env.SPOTIFY_CLIENT_SECRET &&
    env.REDIRECT_URI &&
    env.TOKENS &&
    env.STATE &&
    env.SESSION_DO
  );
}

function cacheKeyNow(deviceId) {
  return `now:${deviceId}`;
}
function cacheKeyLast(deviceId) {
  return `last:${deviceId}`;
}
function cacheKeyRateLock(deviceId) {
  return `rl:${deviceId}`;
}

function parseRetryAfterSeconds(retryAfterHeader) {
  if (!retryAfterHeader) return null;
  const n = parseInt(retryAfterHeader, 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return clampInt(n, 1, RL_MAX_SEC);
}

async function tokenExchange(env, code) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: env.REDIRECT_URI
  });

  const res = await fetch(SPOTIFY_TOKEN, {
    method: "POST",
    headers: {
      authorization: basicAuth(env.SPOTIFY_CLIENT_ID, env.SPOTIFY_CLIENT_SECRET),
      "content-type": "application/x-www-form-urlencoded"
    },
    body
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`token_exchange_failed:${res.status}:${text}`);
  return JSON.parse(text);
}

async function tokenRefresh(env, refreshToken) {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken
  });

  const res = await fetch(SPOTIFY_TOKEN, {
    method: "POST",
    headers: {
      authorization: basicAuth(env.SPOTIFY_CLIENT_ID, env.SPOTIFY_CLIENT_SECRET),
      "content-type": "application/x-www-form-urlencoded"
    },
    body
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`token_refresh_failed:${res.status}:${text}`);
  return JSON.parse(text);
}

async function spotifyFetch(accessToken, path, init = {}) {
  const res = await fetch(`${SPOTIFY_API}${path}`, {
    ...init,
    headers: {
      ...(init.headers || {}),
      authorization: `Bearer ${accessToken}`
    }
  });

  const retry_after = parseRetryAfterSeconds(res.headers.get("Retry-After"));

  if (res.status === 204) return { status: 204, json: null, text: "", retry_after };

  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch {}
  return { status: res.status, json: parsed, text, retry_after };
}

async function loadTokenRecord(env, deviceId) {
  const raw = await env.TOKENS.get(`tok:${deviceId}`);
  if (!raw) return null;
  return JSON.parse(raw);
}

async function saveTokenRecord(env, deviceId, rec) {
  await env.TOKENS.put(`tok:${deviceId}`, JSON.stringify(rec));
}

async function loadLoginCooldown(env, deviceId) {
  const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
  if (!cache) return 0;
  const key = new Request(`https://cache.local/login_cd:${deviceId}`);
  const hit = await cache.match(key);
  if (!hit) return 0;
  const text = await hit.text();
  const n = parseInt(text, 10);
  return Number.isFinite(n) ? n : 0;
}

async function saveLoginCooldown(env, deviceId, nextAt) {
  const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
  if (!cache) return;
  const key = new Request(`https://cache.local/login_cd:${deviceId}`);
  const resp = new Response(String(nextAt), { headers: { "cache-control": `public, max-age=${LOGIN_COOLDOWN_SEC}` } });
  await cache.put(key, resp);
}

async function loadLoginState(deviceId) {
  const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
  if (!cache) return null;
  const key = new Request(`https://cache.local/login_state:${deviceId}`);
  const hit = await cache.match(key);
  if (!hit) return null;
  try { return await hit.json(); } catch { return null; }
}

async function saveLoginState(deviceId, stateObj) {
  const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
  if (!cache) return;
  const key = new Request(`https://cache.local/login_state:${deviceId}`);
  const resp = json(stateObj, 200, { "cache-control": `public, max-age=${LOGIN_CACHE_TTL_SEC}` });
  await cache.put(key, resp);
}

async function ensureAccessToken(env, deviceId, ownerUuid) {
  const rec = await loadTokenRecord(env, deviceId);
  if (!rec) return { ok: false, error: "not_connected" };
  if (rec.owner !== ownerUuid) return { ok: false, error: "owner_mismatch" };

  const t = nowUnix();
  if (rec.expires_at && rec.expires_at <= (t + 60)) {
    const refreshed = await tokenRefresh(env, rec.refresh_token);
    rec.access_token = refreshed.access_token;
    rec.expires_at = t + (refreshed.expires_in || 3600);
    await saveTokenRecord(env, deviceId, rec);
  }
  return { ok: true, rec };
}

async function getLastGood(env, deviceId) {
  const id = env.SESSION_DO.idFromName(deviceId);
  const stub = env.SESSION_DO.get(id);
  const resp = await stub.fetch("https://do/session/last");
  if (!resp.ok) return null;
  try { return await resp.json(); } catch { return null; }
}

async function putNowCache(env, deviceId, payload, ttlSec) {
  const id = env.SESSION_DO.idFromName(deviceId);
  const stub = env.SESSION_DO.get(id);
  await stub.fetch("https://do/session/now", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ payload, ttl: ttlSec })
  });
}

async function putLastGood(env, deviceId, payload) {
  const id = env.SESSION_DO.idFromName(deviceId);
  const stub = env.SESSION_DO.get(id);
  await stub.fetch("https://do/session/last", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ payload })
  });
}

async function setRateLimitLock(env, deviceId, retryAfterSec) {
  const ttl = clampInt(retryAfterSec || RL_FALLBACK_SEC, 1, RL_MAX_SEC);
  const id = env.SESSION_DO.idFromName(deviceId);
  const stub = env.SESSION_DO.get(id);
  const resp = await stub.fetch("https://do/session/ratelock", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ retry_after: ttl })
  });
  if (resp.ok) {
    try {
      const data = await resp.json();
      if (data && data.retry_after) return data.retry_after;
    } catch {}
  }
  return ttl;
}

async function getRateLimitLock(env, deviceId) {
  const id = env.SESSION_DO.idFromName(deviceId);
  const stub = env.SESSION_DO.get(id);
  const resp = await stub.fetch("https://do/session/ratelock");
  if (!resp.ok) return null;
  try { return await resp.json(); } catch { return { retry_after: RL_FALLBACK_SEC }; }
}

export class SessionDO {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    const now = nowUnix();

    if (path === "/session/now" && request.method === "GET") {
      const rec = await this.state.storage.get(cacheKeyNow(""));
      if (!rec) return new Response(null, { status: 404 });
      if (rec.exp && rec.exp <= now) return new Response(null, { status: 404 });
      return json(rec.payload, 200);
    }

    if (path === "/session/now" && request.method === "PUT") {
      const body = await request.json();
      const ttl = clampInt(body.ttl || NOW_CACHE_TTL_SEC, 1, RL_MAX_SEC);
      await this.state.storage.put(cacheKeyNow(""), { payload: body.payload, exp: now + ttl });
      return json({ ok: true }, 200);
    }

    if (path === "/session/last" && request.method === "GET") {
      const rec = await this.state.storage.get(cacheKeyLast(""));
      if (!rec) return new Response(null, { status: 404 });
      if (rec.exp && rec.exp <= now) return new Response(null, { status: 404 });
      return json(rec.payload, 200);
    }

    if (path === "/session/last" && request.method === "PUT") {
      const body = await request.json();
      await this.state.storage.put(cacheKeyLast(""), { payload: body.payload, exp: now + LAST_GOOD_TTL_SEC });
      return json({ ok: true }, 200);
    }

    if (path === "/session/ratelock" && request.method === "GET") {
      const rec = await this.state.storage.get(cacheKeyRateLock(""));
      if (!rec) return new Response(null, { status: 404 });
      if (rec.exp && rec.exp <= now) return new Response(null, { status: 404 });
      return json({ retry_after: rec.retry_after }, 200);
    }

    if (path === "/session/ratelock" && request.method === "PUT") {
      const body = await request.json();
      const ttl = clampInt(body.retry_after || RL_FALLBACK_SEC, 1, RL_MAX_SEC);
      await this.state.storage.put(cacheKeyRateLock(""), { retry_after: ttl, exp: now + ttl });
      return json({ retry_after: ttl }, 200);
    }

    return json({ ok: false, error: "not_found" }, 404);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/sl/health") {
      return json({
        ok: true,
        configured: configured(env),
        has_tokens_kv: !!env.TOKENS,
        has_state_kv: !!env.STATE,
        has_session_do: !!env.SESSION_DO,
        redirect_uri: env.REDIRECT_URI || ""
      });
    }

    if (!configured(env)) {
      if (path.startsWith("/sl/")) {
        return json({ ok: false, error: "backend_not_configured" }, 503);
      }
      return html("<h3>Backend not configured.</h3><p>Set SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, REDIRECT_URI, and KV bindings.</p>", 503);
    }

    if (path === "/sl/login") {
      const d = url.searchParams.get("d");
      const o = url.searchParams.get("o");
      if (!d || !o) return json({ ok: false, error: "missing_d_or_o" }, 400);

      const t = nowUnix();
      const cd = await loadLoginCooldown(env, d);
      if (cd && cd > t) {
        return json({ ok: false, error: "login_cooldown", retry_after: (cd - t) }, 429);
      }

      const stCached = await loadLoginState(d);
      if (stCached && stCached.o === o && stCached.ts && (t - stCached.ts) < LOGIN_CACHE_TTL_SEC) {
          const auth = new URL(SPOTIFY_AUTHORIZE);
          auth.searchParams.set("client_id", env.SPOTIFY_CLIENT_ID);
          auth.searchParams.set("response_type", "code");
          auth.searchParams.set("redirect_uri", env.REDIRECT_URI);
          auth.searchParams.set("scope", SCOPES);
          auth.searchParams.set("state", stCached.state);
          auth.searchParams.set("show_dialog", "true");
          return redirect(auth.toString(), 302);
      }

      const state = randHex(16);
      await env.STATE.put(`st:${state}`, JSON.stringify({ d, o, ts: t }), { expirationTtl: 600 });
      await saveLoginState(d, { state, o, ts: t });
      await saveLoginCooldown(env, d, t + LOGIN_COOLDOWN_SEC);

      const auth = new URL(SPOTIFY_AUTHORIZE);
      auth.searchParams.set("client_id", env.SPOTIFY_CLIENT_ID);
      auth.searchParams.set("response_type", "code");
      auth.searchParams.set("redirect_uri", env.REDIRECT_URI);
      auth.searchParams.set("scope", SCOPES);
      auth.searchParams.set("state", state);
      auth.searchParams.set("show_dialog", "true");

      return redirect(auth.toString(), 302);
    }

    if (path === "/sl/logout") {
      const d = url.searchParams.get("d");
      const o = url.searchParams.get("o");
      if (!d || !o) return json({ ok: false, error: "missing_d_or_o" }, 400);

      const rec = await loadTokenRecord(env, d);
      if (!rec || rec.owner !== o) return json({ ok: true, cleared: false }, 200);

      await env.TOKENS.delete(`tok:${d}`);
      return json({ ok: true, cleared: true }, 200);
    }

    if (path === "/sl/callback") {
      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      if (!code || !state) return html("<h3>Missing code/state.</h3>", 400);

      const stRaw = await env.STATE.get(`st:${state}`);
      if (!stRaw) return html("<h3>Invalid or expired state.</h3>", 400);

      const st = JSON.parse(stRaw);

      try {
        const tok = await tokenExchange(env, code);
        const t = nowUnix();

        const rec = {
          owner: st.o,
          access_token: tok.access_token,
          refresh_token: tok.refresh_token,
          expires_at: t + (tok.expires_in || 3600),
          created_at: t,
          product: "",
          product_checked_at: 0,
          product_next_check_at: 0
        };

        await saveTokenRecord(env, st.d, rec);

        return html("<h2>Spotify linked successfully.</h2><p>You can close this window and return to Second Life.</p>");
      } catch (e) {
        return html(`<h3>Token exchange failed.</h3><pre>${String(e)}</pre>`, 500);
      }
    }

    if (path === "/sl/status") {
      const d = url.searchParams.get("d");
      const o = url.searchParams.get("o");
      if (!d || !o) return json({ ok: false, error: "missing_d_or_o" }, 400);

      const ensured = await ensureAccessToken(env, d, o);
      if (!ensured.ok) {
        return json({ ok: true, connected: false, premium: false, reason: ensured.error }, 200);
      }

      const rec = ensured.rec;
      const t = nowUnix();

      let me_status = 0;
      let me_error = "";
      let me_product = "";
      const allowProductCheck = (!rec.product_next_check_at || rec.product_next_check_at <= t);
      if (allowProductCheck && (!rec.product_checked_at || rec.product_checked_at <= t - PRODUCT_REFRESH_SEC)) {
        const me = await spotifyFetch(rec.access_token, "/me");
        me_status = me.status || 0;
        if (me.status === 200 && me.json) {
          me_product = me.json.product || "";
          if (me_product != "") rec.product = me_product;
          rec.product_checked_at = t;
          rec.product_next_check_at = 0;
          await saveTokenRecord(env, d, rec);
        } else if (me.status === 429) {
          const retryAfter = me.retry_after || RL_FALLBACK_SEC;
          rec.product_next_check_at = t + clampInt(retryAfter, 1, RL_MAX_SEC);
          me_error = me.text || "";
          await saveTokenRecord(env, d, rec);
        } else if (me.status && me.status !== 200) {
          me_error = me.text || "";
          rec.product_checked_at = t;
          await saveTokenRecord(env, d, rec);
        }
      }

      return json({
        ok: true,
        connected: true,
        premium: (rec.product === "premium")
      }, 200);
    }

    if (path === "/sl/now") {
      try {
        const d = url.searchParams.get("d");
        const o = url.searchParams.get("o");
        if (!d || !o) return json({ ok: false, error: "missing_d_or_o" }, 400);

        const ensured = await ensureAccessToken(env, d, o);
        if (!ensured.ok) return json({ ok: true, connected: false, premium: false, reason: ensured.error }, 200);

        const rec = ensured.rec;

        // /me refresh moved to /sl/status to avoid rate limits during polling

        const cache = (typeof caches !== "undefined" && caches.default) ? caches.default : null;
        const cacheKey = new Request(request.url, { method: "GET" });

        if (cache) {
          const edgeCached = await cache.match(cacheKey);
          if (edgeCached) return edgeCached;
        }

        const lock = await getRateLimitLock(env, d);
        if (lock) {
          const last = await getLastGood(env, d);
          const ttl = clampInt(lock.retry_after || RL_FALLBACK_SEC, 1, RL_MAX_SEC);

          if (last) {
            const payload = { ...last, stale: true, rate_limited: true, retry_after: ttl };
            const resp = json(payload, 200, { "cache-control": `public, max-age=${ttl}` });
            if (cache) ctx?.waitUntil(cache.put(cacheKey, resp.clone()));
            return resp;
          }

          const resp = json({ ok: false, error: "spotify_error", status: 429, retry_after: ttl }, 429, {
            "cache-control": `public, max-age=${ttl}`
          });
          if (cache) ctx?.waitUntil(cache.put(cacheKey, resp.clone()));
          return resp;
        }

        // KV now-cache disabled (KV enforces >=60s TTL). Edge cache handles short TTL.

        const cur = await spotifyFetch(rec.access_token, "/me/player/currently-playing");

        if (cur.status === 204) {
          const payload = {
            ok: true, connected: true, premium: (rec.product === "premium"),
            is_playing: false, name: "", artist: "", duration_ms: 0, progress_ms: 0
          };
          await putNowCache(env, d, payload, NOW_CACHE_TTL_SEC);
          const resp = json(payload, 200, { "cache-control": `public, max-age=${NOW_CACHE_TTL_SEC}` });
          if (cache) ctx?.waitUntil(cache.put(cacheKey, resp.clone()));
          return resp;
        }

        if (cur.status === 429) {
          const ttl = await setRateLimitLock(env, d, cur.retry_after);
          const last = await getLastGood(env, d);

          if (last) {
            const payload = { ...last, stale: true, rate_limited: true, retry_after: ttl };
            const resp = json(payload, 200, { "cache-control": `public, max-age=${ttl}` });
            if (cache) ctx?.waitUntil(cache.put(cacheKey, resp.clone()));
            return resp;
          }

          const resp = json({ ok: false, error: "spotify_error", status: 429, retry_after: ttl }, 429, {
            "cache-control": `public, max-age=${ttl}`
          });
          if (cache) ctx?.waitUntil(cache.put(cacheKey, resp.clone()));
          return resp;
        }

        if (cur.status !== 200 || !cur.json) {
          if (cur.status >= 500) {
            return json({ ok: false, error: "spotify_error", status: cur.status }, 200, { "cache-control": "no-store" });
          }
          return json({ ok: false, error: "spotify_error", status: cur.status }, cur.status);
        }

        const item = cur.json.item;
        const payload = {
          ok: true,
          connected: true,
          premium: (rec.product === "premium"),
          product: rec.product || "",
          product_checked_at: rec.product_checked_at || 0,
          is_playing: !!cur.json.is_playing,
          timestamp: cur.json.timestamp || 0,
          name: item?.name || "",
          artist: (item?.artists && item.artists[0]?.name) ? item.artists[0].name : "",
          duration_ms: item?.duration_ms || 0,
          progress_ms: cur.json.progress_ms || 0
        };

        // Skip KV now-cache (KV min TTL 60s)
        await putLastGood(env, d, payload);

        const resp = json(payload, 200, { "cache-control": `public, max-age=${NOW_CACHE_TTL_SEC}` });
        if (cache) ctx?.waitUntil(cache.put(cacheKey, resp.clone()));
        return resp;
      } catch (err) {
        return json({ ok: false, error: "worker_exception", message: String(err) }, 200, { "cache-control": "no-store" });
      }
    }

    if (path === "/sl/control") {
      if (request.method !== "POST") return json({ ok: false, error: "method_not_allowed" }, 405);

      let body;
      try { body = await request.json(); }
      catch { return json({ ok: false, error: "invalid_json" }, 400); }

      const d = body.d;
      const o = body.o;
      const cmd = body.cmd;
      if (!d || !o || !cmd) return json({ ok: false, error: "missing_d_o_cmd" }, 400);

      const ensured = await ensureAccessToken(env, d, o);
      if (!ensured.ok) return json({ ok: false, error: "not_connected" }, 401);

      const rec = ensured.rec;

      let apiPath = "";
      let method = "POST";
      if (cmd === "next") apiPath = "/me/player/next";
      else if (cmd === "previous") apiPath = "/me/player/previous";
      else if (cmd === "pause") { apiPath = "/me/player/pause"; method = "PUT"; }
      else if (cmd === "play")  { apiPath = "/me/player/play";  method = "PUT"; }
      else return json({ ok: false, error: "unknown_cmd" }, 400);

      const res = await spotifyFetch(rec.access_token, apiPath, { method });

      if (res.status === 204 || res.status === 200) return json({ ok: true }, 200);
      if (res.status === 403) return json({ ok: false, error: "premium_required" }, 403);
      if (res.status === 404) return json({ ok: false, error: "no_active_device" }, 404);
      if (res.status === 429) {
        const ttl = await setRateLimitLock(env, d, res.retry_after);
        return json({ ok: false, error: "spotify_error", status: 429, retry_after: ttl }, 429);
      }
      if (res.status >= 500) {
        return json({ ok: false, error: "spotify_error", status: res.status }, 200);
      }
      return json({ ok: false, error: "spotify_error", status: res.status }, res.status);
    }

    return json({ ok: false, error: "not_found" }, 404);
  }
}