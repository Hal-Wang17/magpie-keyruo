# magpie-keyruo

[KEY RUO](https://keyruo.com/) 的 Magpie 供应商插件（兼容 OpenCode 插件接口）。供应商 ID 为 `keyruo`，默认 API 网关端点为 `https://api.keyruo.com/v1`，模型名称形如 `keyruo/gpt-6.1-sol`。

支持浏览器、邮箱密码、网页令牌、API Key 与 Telegram 会话凭据登录，多账号、网页会话续期与密码自动恢复、分组模型路由、长会话历史封装，以及向 Telegram `@keyruobot` 每日签到获取 32 位十六进制兑换码并自动调用 `https://keyruo.com/api/v1/redeem` 兑换为账户余额。

## 安装

```powershell
magpie plugin add github:Hal-Wang17/magpie-keyruo
magpie plugin login keyruo
magpie provider test keyruo
magpie quota keyruo
```

也可以在 Magpie 界面的「插件」中添加 `github:Hal-Wang17/magpie-keyruo`。

## 登录方式

| 登录方式 | 用法 | 模型与用量 | 每日签到兑换 |
| --- | --- | --- | --- |
| 邮箱密码 + Telegram 会话凭据（自动签到兑换） | 填写网站邮箱密码，直接粘贴 Telegram `StringSession` 或会话 JSON 凭据包 | 支持 | 支持 |
| KEY RUO 网页令牌 + Telegram 会话凭据（推荐签到） | 粘贴网页 `access_token`（或 JSON）与 Telegram 会话凭据 | 支持 | 支持 |
| 邮箱密码 + Telegram 签到（扫码或验证码） | 填写网站邮箱密码与 Telegram API ID / API Hash，在本机授权页扫码或输入验证码 | 支持 | 支持 |
| KEY RUO 浏览器登录（可选附带 Telegram 会话凭据） | 在独立 Chrome / Edge 窗口正常登录（自动遵循 Magpie 直连/代理设置），可选同时附带 Telegram 会话 | 支持 | 附带会话时支持 |
| KEY RUO 邮箱密码登录 | 填写网站邮箱和密码（可选开启填写 Telegram 会话凭据） | 支持 | 附带会话时支持 |
| KEY RUO 网页令牌 | 粘贴裸 `access_token` 或令牌 JSON（可选开启填写 Telegram 会话凭据） | 支持 | 附带会话时支持 |
| KEY RUO API Key | 填入 `sk-…` 密钥，验证 `https://api.keyruo.com/v1/models` | 支持 | 不支持 |

### Telegram 会话凭据格式支持

在需要填写 `Telegram 会话凭据` 的表单中，支持以下任一格式：
1. **裸 `StringSession`**（兼容 Telethon 紧凑二进制格式与 Teleproto/GramJS 文本格式），同时填写 `Telegram API ID`、`Telegram API Hash` 与可选 `socks5://主机:端口` 代理。
2. **完整会话 JSON 凭据包**（填入首栏后，API ID 与 API Hash 可留空），例如：
   - `{"version":1,"api_id":12345,"api_hash":"…","session":"1…","proxy":"socks5://127.0.0.1:17895"}`
   - 或 Magpie 账号结构中的 `{"apiId":12345,"apiHash":"…","session":"1…","proxy":"socks5://127.0.0.1:17895"}`

## Telegram 签到与自动兑换流程

1. 连接已核验的用户 Telegram 会话并固定解析 `@keyruobot`（Bot ID `9043183295`）。
2. 先检查北京时间当日聊天记录：
   - 若当日已有未入账的签到兑换码消息，直接进入网站兑换校验，不重复点击按钮；
   - 若当日已有 `今天已经签到过了，明天再来。`，直接标记今日完成。
3. 若会话中尚无带 `✅ 每日签到`（callback `checkin`）的菜单，自动发送一次 `/start` 拉出菜单，并在点击前持久化当日签到意图锁。
4. 点击 `✅ 每日签到` 后读取机器人回执中的 32 位十六进制兑换码，先核对 `GET /api/v1/redeem/history`，确认未兑换后调用 `POST /api/v1/redeem` `{ "code": "…" }` 入账余额；若兑换超时或中断，下次运行会从当日历史消息与兑换记录自动恢复，不丢失兑换码也不重复点击。

## 验证

```powershell
bun install
node --test test/*.test.mjs
```

## 许可

[MIT](LICENSE)

## 模型家族与原生协议

- 自动纳入 `openai`（如 `gpt专线`）、`anthropic`（如 `claude专线`）、`gemini` 平台分组，并按模型 ID 路由到对应分组密钥。
- `claude-*` 走 Anthropic 原生 `@ai-sdk/anthropic`（`/v1/messages`），自动携带 `x-api-key`、`anthropic-version` 及 Claude Code 客户端标识（`user-agent: claude-cli/...` 与 Claude Code system 标识，以通过站点客户端门禁）。
- `gemini-*` 走 Google 原生 `@ai-sdk/google`（`/v1beta/models/<id>:streamGenerateContent`）。
- `gpt-*` / `codex-*` 及因上游关闭 `/v1/chat/completions` 的其他模型统一走 OpenAI Responses（`/v1/responses`），自动附带 Codex 客户端标识。
