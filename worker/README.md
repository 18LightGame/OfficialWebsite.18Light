# 訂閱代理 Worker

把 Mailchimp 的 audience id / API key 從前端搬到伺服器端，並在中間加上
Turnstile、honeypot、停留時間與速率限制，讓機器人無法直接打 Mailchimp。

## 部署步驟

### 1. 建立 Turnstile widget

Cloudflare Dashboard → Turnstile → Add site

- Domain 填 `18light.cc`，另外把 `18light.aoshen.com.tw` 也加進去（測試站）
- Widget mode 選 **Managed**
- 記下 **Site Key**（公開，要貼進前端）與 **Secret Key**（不可外流）

### 2. 設定 wrangler.toml

編輯 `wrangler.toml`，填入：

- `MAILCHIMP_SERVER_PREFIX`：API key 結尾那段，例如 `us22`
- `MAILCHIMP_LIST_ID`：**新建立的** audience id（舊的 `2633d14e4a` 已外流）
- `MAILCHIMP_TAGS`：標籤名稱，逗號分隔，可留空

### 3. 設定 secrets

```bash
cd worker
npx wrangler secret put MAILCHIMP_API_KEY
npx wrangler secret put TURNSTILE_SECRET_KEY
```

Mailchimp API key：Account → Extras → API keys → Create A Key。
建議另開一把專用 key，日後要撤銷不影響其他系統。

### 4.（選用）開啟速率限制

```bash
npx wrangler kv namespace create RATE_LIMIT
```

把回傳的 id 填進 `wrangler.toml` 的 `[[kv_namespaces]]` 區塊並解除註解。
不開的話 Worker 會自動略過速率限制，其他防護照常運作。

### 5. 部署

```bash
npx wrangler deploy
```

### 6. 前端填入 Site Key

把 Turnstile 的 Site Key 填進 `../js/subscribe.js` 最上面的 `TURNSTILE_SITE_KEY`，
commit 後推上 dev 分支測試，確認沒問題再合併到 main。

## 驗證有擋住

部署後直接用 curl 模擬機器人，應該全部被拒：

```bash
# 沒有 Turnstile token
curl -X POST https://18light.cc/api/subscribe \
  -H "Origin: https://18light.cc" -H "content-type: application/json" \
  -d '{"email":"test@example.com","elapsed":9999}'
# → {"ok":false,"code":"captcha_required"}

# 來源不在允許清單
curl -X POST https://18light.cc/api/subscribe \
  -H "content-type: application/json" -d '{"email":"test@example.com"}'
# → {"ok":false,"code":"forbidden_origin"}
```

## 回傳碼

| code | 意義 |
| --- | --- |
| `subscribed` | 成功，已寄出確認信 |
| `already_subscribed` | 這個信箱已在名單中，已補上 `MAILCHIMP_TAGS` 的標籤（`WebSite`），不改訂閱狀態；補失敗只記 log，仍回這個碼 |
| `invalid_email` | Email 格式錯誤 |
| `too_fast` | 停留時間過短 |
| `captcha_required` / `captcha_failed` | Turnstile 未通過 |
| `rate_limited` | 同一 IP 超過每小時上限 |
| `rejected_by_mailchimp` | Mailchimp 拒絕（無效信箱、曾退訂等） |
| `forbidden_origin` | 來源網域不在允許清單 |
| `upstream_error` | Mailchimp 連線失敗 |
