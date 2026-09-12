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
        Authorization: "Basic " + btoa("anystring:" + env.MAILCHIMP_API_KEY),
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

  // 已經在名單裡：對使用者來說不是錯誤
  if (res.status === 400 && title === "Member Exists") {
    return json({ ok: true, code: "already_subscribed" }, 200, corsOrigin);
  }
  // Mailchimp 判定信箱無效 / 曾經退訂或被標記為濫用
  if (res.status === 400) {
    return json({ ok: false, code: "rejected_by_mailchimp" }, 400, corsOrigin);
  }

  return json({ ok: false, code: "upstream_error" }, 502, corsOrigin);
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
