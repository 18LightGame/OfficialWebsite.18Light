/**
 * 18LIGHT 訂閱代理 (Cloudflare Worker)
 *
 * 目的：不要再把 Mailchimp 的 u / id 暴露在前端。
 * 前端只知道 https://18light.cc/api/subscribe，Mailchimp API key
 * 與 audience id 只存在 Worker 的環境變數 / secret 裡。
 *
 * 防護順序（由便宜到昂貴）：
 *   1. Origin 允許清單   — 擋掉一般瀏覽器誤用（非安全邊界，可被偽造）
 *   2. honeypot 欄位     — 擋掉無腦填滿所有欄位的 bot
 *   3. 停留時間          — 擋掉秒填秒送的 bot
 *   4. Turnstile 驗證    — 真正的門檻，機器人拿不到有效 token
 *   5. IP 速率限制       — 擋掉拿到 token 後想大量灌的情況
 */

const RATE_LIMIT_MAX = 5;        // 同一 IP 每小時最多幾次
const RATE_LIMIT_WINDOW = 3600;  // 秒
const MIN_ELAPSED_MS = 3000;     // 表單開啟到送出至少要幾毫秒

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowList = (env.ALLOWED_ORIGINS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const corsOrigin = allowList.includes(origin) ? origin : null;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(corsOrigin) });
    }
    if (request.method !== "POST") {
      return json({ ok: false, code: "method_not_allowed" }, 405, corsOrigin);
    }
    if (!corsOrigin) {
      return json({ ok: false, code: "forbidden_origin" }, 403, null);
    }

    let payload;
    try {
      payload = await request.json();
    } catch {
      return json({ ok: false, code: "bad_request" }, 400, corsOrigin);
    }

    const email = String(payload.email || "").trim().toLowerCase();
    const lname = String(payload.lname || "").trim().slice(0, 80);
    const honeypot = String(payload.company || "").trim();
    const elapsed = Number(payload.elapsed || 0);
    const token = String(payload.token || "");

    // 2. honeypot：真人看不到這個欄位，有填就是 bot。
    //    回傳成功，讓 bot 以為得手，不給它調整的線索。
    if (honeypot) {
      return json({ ok: true, code: "subscribed" }, 200, corsOrigin);
    }

    // 3. 停留時間過短
    if (!Number.isFinite(elapsed) || elapsed < MIN_ELAPSED_MS) {
      return json({ ok: false, code: "too_fast" }, 429, corsOrigin);
    }

    if (!isValidEmail(email)) {
      return json({ ok: false, code: "invalid_email" }, 400, corsOrigin);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";

    // 4. Turnstile
    if (!token) {
      return json({ ok: false, code: "captcha_required" }, 400, corsOrigin);
    }
    const captchaOk = await verifyTurnstile(token, env.TURNSTILE_SECRET_KEY, ip);
    if (!captchaOk) {
      return json({ ok: false, code: "captcha_failed" }, 403, corsOrigin);
    }

    // 5. 速率限制（未綁定 KV 時自動略過）
    if (env.RATE_LIMIT) {
      const key = `rl:${ip}`;
      const current = Number((await env.RATE_LIMIT.get(key)) || 0);
      if (current >= RATE_LIMIT_MAX) {
        return json({ ok: false, code: "rate_limited" }, 429, corsOrigin);
      }
      await env.RATE_LIMIT.put(key, String(current + 1), {
        expirationTtl: RATE_LIMIT_WINDOW,
      });
    }

    return await subscribeToMailchimp({ email, lname, env, corsOrigin });
  },
};

async function subscribeToMailchimp({ email, lname, env, corsOrigin }) {
  const dc = env.MAILCHIMP_SERVER_PREFIX;
  const listId = env.MAILCHIMP_LIST_ID;
  const url = `https://${dc}.api.mailchimp.com/3.0/lists/${listId}/members`;
  const authorization = "Basic " + btoa("anystring:" + env.MAILCHIMP_API_KEY);

  const tags = (env.MAILCHIMP_TAGS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const body = {
    email_address: email,
    // pending = 雙重確認(double opt-in)。除非你非常清楚後果，不要改成 subscribed。
    status: env.SUBSCRIBE_STATUS || "pending",
    merge_fields: lname ? { LNAME: lname } : {},
  };
  if (tags.length) body.tags = tags;

  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: authorization,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  } catch {
    return json({ ok: false, code: "upstream_error" }, 502, corsOrigin);
  }

  if (res.ok) {
    return json({ ok: true, code: "subscribed" }, 200, corsOrigin);
  }

  const data = await res.json().catch(() => ({}));
  const title = data.title || "";

  // 已經在名單裡：對使用者來說不是錯誤。
  // 同一份名單也給 HornyDoge 官網用，先在那邊訂閱的人要靠這裡補上本站標籤。
  // 只補標籤、不動訂閱狀態（已退訂的人不會被重新訂閱）；補失敗只記 log，照樣回已訂閱。
  if (res.status === 400 && title === "Member Exists") {
    if (tags.length) await addTags({ url, authorization, email, tags });
    return json({ ok: true, code: "already_subscribed" }, 200, corsOrigin);
  }
  // Mailchimp 判定信箱無效 / 曾經退訂或被標記為濫用
  if (res.status === 400) {
    return json({ ok: false, code: "rejected_by_mailchimp" }, 400, corsOrigin);
  }

  return json({ ok: false, code: "upstream_error" }, 502, corsOrigin);
}

// POST /lists/{list_id}/members/{subscriber_hash}/tags 只改標籤，不會改變訂閱狀態
async function addTags({ url, authorization, email, tags }) {
  try {
    const res = await fetch(`${url}/${md5(email)}/tags`, {
      method: "POST",
      headers: { Authorization: authorization, "content-type": "application/json" },
      body: JSON.stringify({ tags: tags.map((name) => ({ name, status: "active" })) }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("add tags failed", res.status, detail.slice(0, 300));
    }
  } catch (err) {
    console.error("add tags failed", String(err));
  }
}

// Mailchimp 的 subscriber_hash = 小寫信箱的 MD5。Web Crypto 標準不含 MD5，這裡用純 JS 實作。
function md5(str) {
  const bytes = new TextEncoder().encode(str);
  const len = bytes.length;
  const words = new Uint32Array((((len + 8) >>> 6) + 1) * 16);
  for (let i = 0; i < len; i++) words[i >> 2] |= bytes[i] << ((i % 4) * 8);
  words[len >> 2] |= 0x80 << ((len % 4) * 8);
  words[words.length - 2] = len * 8;
  words[words.length - 1] = Math.floor(len / 0x20000000);

  const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  const K = [];
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let off = 0; off < words.length; off += 16) {
    let a = a0, b = b0, c = c0, d = d0;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      let f, g;
      if (round === 0) { f = (b & c) | (~b & d); g = i; }
      else if (round === 1) { f = (d & b) | (~d & c); g = (5 * i + 1) % 16; }
      else if (round === 2) { f = b ^ c ^ d; g = (3 * i + 5) % 16; }
      else { f = c ^ (b | ~d); g = (7 * i) % 16; }
      const sum = (a + f + K[i] + words[off + g]) >>> 0;
      const sh = S[round * 4 + (i % 4)];
      a = d; d = c; c = b;
      b = (b + ((sum << sh) | (sum >>> (32 - sh)))) >>> 0;
    }
    a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0;
  }
  return [a0, b0, c0, d0]
    .map((n) => [0, 8, 16, 24].map((s) => ((n >>> s) & 0xff).toString(16).padStart(2, "0")).join(""))
    .join("");
}

async function verifyTurnstile(token, secret, ip) {
  try {
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", token);
    form.append("remoteip", ip);
    const res = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      { method: "POST", body: form }
    );
    const data = await res.json();
    return data.success === true;
  } catch {
    return false;
  }
}

function isValidEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

function corsHeaders(origin) {
  const headers = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin) headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(payload, status, corsOrigin) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...corsHeaders(corsOrigin),
    },
  });
}
