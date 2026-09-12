/**
 * 訂閱表單 — 改打自家的 Cloudflare Worker 代理。
 *
 * 舊版直接用 JSONP 打 Mailchimp 的 post-json，等於把 audience id 送給機器人，
 * 它們抓過一次就能永遠繞過網站直灌名單。現在 Mailchimp 的位址只存在 Worker 裡。
 */
(function () {
  "use strict";

  // Cloudflare Turnstile 的 Site Key（公開金鑰，可以放在前端）
  var TURNSTILE_SITE_KEY = "0x4AAAAAAExHi5OmZoy5EVzw";
  var ENDPOINT = "https://18light-subscribe.a271954.workers.dev";

  var form = document.getElementById("mc-embedded-subscribe-form");
  if (!form) return;

  var statusEl = document.getElementById("mc-status");
  var submitBtn = document.getElementById("mc-embedded-subscribe");
  var isEn = (document.documentElement.lang || "").toLowerCase().indexOf("en") === 0;
  var openedAt = Date.now();
  var sending = false;
  var widgetId = null;

  // 成功訊息要對應 Worker 的 SUBSCRIBE_STATUS：
  // subscribed = 直接加入名單（目前設定，不寄確認信）
  // pending    = 寄確認信，這時要改成提示使用者去收信
  var T = isEn
    ? {
        sending: "sending...",
        subscribed: "✅ Thanks for subscribing!",
        already: "✅ You are already on our list.",
        emailRequired: "Email is required",
        invalidEmail: "❌ Please enter a valid email address",
        tooFast: "❌ Please take a moment and try again",
        captcha: "❌ Verification failed, please try again",
        rateLimited: "❌ Too many attempts, please try again later",
        upstream: "❌ Service temporarily unavailable, please try again later",
        rejected: "❌ This address was rejected, please use another one",
        failed: "❌ Something went wrong, please try again later"
      }
    : {
        sending: "送出中...",
        subscribed: "✅ 感謝訂閱！",
        already: "✅ 這個信箱已經訂閱過了。",
        emailRequired: "Email必填",
        invalidEmail: "❌ 請輸入正確的 Email 格式",
        tooFast: "❌ 請稍候片刻再送出",
        captcha: "❌ 驗證未通過，請再試一次",
        rateLimited: "❌ 嘗試次數過多，請稍後再試",
        upstream: "❌ 訂閱服務暫時無法使用，請稍後再試",
        rejected: "❌ 這個信箱無法訂閱，請換一個試試",
        failed: "❌ 發送失敗：請稍後再試"
      };

  function setStatus(text, color) {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.style.color = color;
  }

  function setSending(on) {
    sending = on;
    if (submitBtn) submitBtn.disabled = on;
  }

  function getTurnstileToken() {
    if (window.turnstile && widgetId !== null) {
      try {
        return window.turnstile.getResponse(widgetId) || "";
      } catch (err) {
        /* widget 尚未就緒，往下用 hidden input 取 */
      }
    }
    var input = form.querySelector('[name="cf-turnstile-response"]');
    return input ? input.value : "";
  }

  function resetTurnstile() {
    if (window.turnstile && widgetId !== null) {
      try {
        window.turnstile.reset(widgetId);
      } catch (err) {
        /* ignore */
      }
    }
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    if (sending) return;

    var emailEl = document.getElementById("mce-EMAIL");
    var lnameEl = document.getElementById("mce-LNAME");
    var hpEl = document.getElementById("mce-COMPANY");

    var email = emailEl ? emailEl.value.trim() : "";
    var lname = lnameEl ? lnameEl.value.trim() : "";

    if (email === "") {
      alert(T.emailRequired);
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      setStatus(T.invalidEmail, "red");
      return;
    }

    var token = getTurnstileToken();
    if (!token) {
      setStatus(T.captcha, "red");
      resetTurnstile();
      return;
    }

    setSending(true);
    setStatus(T.sending, "#555");

    fetch(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: email,
        lname: lname,
        company: hpEl ? hpEl.value : "",
        elapsed: Date.now() - openedAt,
        token: token
      })
    })
      .then(function (res) {
        return res.json().catch(function () {
          return { ok: false, code: "failed" };
        });
      })
      .then(function (data) {
        if (data.ok && data.code === "already_subscribed") {
          setStatus(T.already, "green");
          form.reset();
          return;
        }
        if (data.ok) {
          setStatus(T.subscribed, "green");
          form.reset();
          return;
        }

        var messages = {
          invalid_email: T.invalidEmail,
          too_fast: T.tooFast,
          captcha_required: T.captcha,
          captcha_failed: T.captcha,
          rate_limited: T.rateLimited,
          rejected_by_mailchimp: T.rejected,
          upstream_error: T.upstream,
          forbidden_origin: T.upstream
        };
        // 把實際代碼留在 console，方便日後排查（使用者看到的仍是友善訊息）
        if (window.console) console.warn("subscribe failed:", data.code);
        setStatus(messages[data.code] || T.failed, "red");
      })
      .catch(function () {
        setStatus(T.failed, "red");
      })
      .then(function () {
        setSending(false);
        resetTurnstile();
      });
  });

  // Turnstile 用明確 render：site key 只寫在這一支檔案，8 個頁面不用各自維護。
  // 這支 script 必須排在 turnstile 的 api.js 之前，callback 才來得及註冊。
  window.onTurnstileLoad = function () {
    var widget = form.querySelector(".cf-turnstile");
    if (!widget) return;
    widgetId = window.turnstile.render(widget, {
      sitekey: TURNSTILE_SITE_KEY,
      theme: "auto",
      language: isEn ? "en" : "zh-tw"
    });
  };
})();
