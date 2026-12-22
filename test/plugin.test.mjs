import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Api, TelegramClient } from "teleproto"
import { StringSession } from "teleproto/sessions"
import { browserArgs, findBrowser, profileRoot, resolveBrowserProxy } from "../browser.mjs"
import { parseSession, redeemReceipt } from "../client.mjs"
import { KeyruoPlugin } from "../index.mjs"
import { parseTelegramSessionCredentials, telegramCredentials, telegramTransport, verifyTelegram } from "../telegram-client.mjs"
import { parseBotReply, shanghaiDay, telegramCheckin } from "../telegram-checkin.mjs"

const packed = (address = [149, 154, 167, 51]) => "1" + Buffer.concat([
  Buffer.from([2, ...address, 1, 187]), Buffer.alloc(256, 27),
]).toString("base64url")

const sampleCode = "0123456789abcdef0123456789abcdef"
const claimText = `签到成功！+100 积分（连续 2 天）\n\n你的 100 积分兑换码：\n${sampleCode}\n\n登录 keyruo.com → 打开「兑换」页输入，或直接点下面按钮。请尽快使用。`
const alreadyText = "今天已经签到过了，明天再来。\n当前连续签到：2 天"
const menuMsg = {
  id: 1147,
  text: "你好！这里是 keyruo公益 的积分机器人。",
  date: 1_766_362_000,
  buttons: [{ label: "✅ 每日签到", data: "636865636b696e" }, { label: "🏆 邀请排行", data: "72616e6b" }],
}

test("浏览器 profile 与 Magpie 宿主直连/代理参数映射正确", async () => {
  assert.equal(profileRoot({ LOCALAPPDATA: "C:/Local" }, "win32"), join("C:/Local", "magpie", "keyruo-browser"))
  assert.equal(findBrowser({ KEYRUO_BROWSER: "C:/Windows/System32/notepad.exe" }, "win32"), "C:/Windows/System32/notepad.exe")

  const magpieGlobals = { [Symbol.for("magpie.spawnedBy")]: () => "keyruo" }
  const direct = await resolveBrowserProxy("https://keyruo.com/login", {
    env: { MAGPIE_HTTPS_PROXY: "http://127.0.0.1:7897" },
    globals: magpieGlobals,
    probe: async () => ({ https: "", http: "", all: "", no: "" }),
  })
  assert.deepEqual(direct, { mode: "direct", args: ["--no-proxy-server"] })
  assert.ok(browserArgs("C:/tmp/p", 9222, "https://keyruo.com/login", { proxyArgs: direct.args }).includes("--no-proxy-server"))
})

test("Telegram 会话凭据支持裸 StringSession 与完整 JSON 凭据包，并固定核验 @keyruobot", async t => {
  const bundle = JSON.stringify({
    version: 1,
    api_id: 12345,
    api_hash: "a".repeat(32),
    session: packed(),
    user_id: 17,
    proxy: "socks5://127.0.0.1:17895",
  })
  const parsed = parseTelegramSessionCredentials({ telegramSession: bundle })
  assert.equal(parsed.apiId, 12345)
  assert.equal(parsed.proxy, "socks5://127.0.0.1:17895")
  assert.equal(parsed.userId, "17")
  const session = new StringSession(parsed.session)
  await session.load()
  assert.equal(session.serverAddress, "149.154.167.51")

  assert.equal(telegramCredentials({ telegramEnabled: "no" }), undefined)
  assert.equal(telegramCredentials({ telegramEnabled: "yes", telegramSession: bundle }).apiId, 12345)

  const bot = { id: 9043183295n, accessHash: 9n, bot: true, username: "KeyRuoBot" }
  t.mock.method(TelegramClient.prototype, "connect", async () => {})
  t.mock.method(TelegramClient.prototype, "destroy", async () => {})
  t.mock.method(TelegramClient.prototype, "invoke", async request => {
    if (request instanceof Api.users.GetUsers) return [{ className: "User", id: 17n }]
    if (request instanceof Api.contacts.ResolveUsername) {
      assert.equal(request.username, "keyruobot")
      return { peer: new Api.PeerUser({ userId: bot.id }), users: [bot] }
    }
    if (request instanceof Api.messages.GetBotCallbackAnswer) {
      assert.equal(request.msgId, menuMsg.id)
      assert.equal(request.data.toString(), "checkin")
      return { message: undefined }
    }
    throw new Error(`unexpected ${request.className}`)
  })

  const verified = await verifyTelegram(parsed)
  assert.equal(verified.userId, "17")
  const connected = await telegramTransport(verified, AbortSignal.timeout(1000))
  await connected.click(menuMsg.id)
  await connected.close()

  bot.id = 999n
  await assert.rejects(() => telegramTransport(verified, AbortSignal.timeout(1000)), /机器人身份/)
})

test("@keyruobot 回执解析识别签到兑换码与今日已签", () => {
  assert.deepEqual(parseBotReply(claimText), {
    kind: "claimed",
    points: 100,
    streak: 2,
    code: sampleCode,
  })
  assert.deepEqual(parseBotReply(alreadyText), {
    kind: "already",
    streak: 2,
  })
  assert.equal(parseBotReply("无关群消息"), undefined)
  assert.deepEqual(redeemReceipt({ type: "balance", value: 100, new_balance: 250.5, message: "兑换成功" }), {
    type: "balance",
    credit: 100,
    newBalance: 250.5,
    message: "兑换成功",
  })
})

test("Telegram 签到点击一次获取兑换码并自动调用网站兑换，落盘不含兑换码明文", async t => {
  const directory = await mkdtemp(join(tmpdir(), "keyruo-tg-test-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const fixedNow = Date.parse("2026-12-22T01:00:00Z") // 09:00 Asia/Shanghai
  const serverSec = Math.floor(fixedNow / 1000)
  let now = fixedNow
  let clicks = 0
  let redeems = 0
  let currentHistory = [{ id: menuMsg.id, incoming: { ...menuMsg, date: serverSec - 3600 } }]

  const checker = telegramCheckin(directory, {
    now: () => now,
    timeoutMs: 500,
    pollMs: 10,
    connect: async () => ({
      userId: "17",
      serverTime: async () => serverSec,
      history: async () => currentHistory,
      click: async id => {
        assert.equal(id, menuMsg.id)
        clicks++
        currentHistory = [
          { id: 1148, incoming: { id: 1148, text: claimText, date: serverSec + 1, buttons: [] } },
          ...currentHistory,
        ]
        return undefined
      },
      close: async () => {},
    }),
  })

  const credentials = { apiId: 12345, apiHash: "a".repeat(32), session: packed(), userId: "17", proxy: "" }
  const redeem = async code => {
    assert.equal(code, sampleCode)
    redeems++
    return { type: "balance", credit: 100, newBalance: 220 }
  }

  const [first, concurrent] = await Promise.all([
    checker.run(credentials, { accountScope: "u1", redeem, redeemHistory: async () => [] }),
    checker.run(credentials, { accountScope: "u1", redeem, redeemHistory: async () => [] }),
  ])
  assert.equal(first.outcome, "claimed")
  assert.equal(first.credit, 100)
  assert.equal(first.streak, 2)
  assert.equal(first.until, shanghaiDay(fixedNow).resetsAt)
  assert.deepEqual(first, concurrent)
  assert.equal(clicks, 1)
  assert.equal(redeems, 1)

  // Second call on the same Beijing day returns done immediately without touching Telegram or redeem
  const again = await checker.run(credentials, { accountScope: "u1", redeem, redeemHistory: async () => [] })
  assert.equal(again.outcome, "done")
  assert.equal(clicks, 1)
  assert.equal(redeems, 1)

  // State file must NOT store raw redeem code
  const stateDir = join(directory, "keyruo-telegram-checkin")
  const [stateFile] = await readdir(stateDir)
  const rawState = await readFile(join(stateDir, stateFile), "utf8")
  assert.ok(!rawState.includes(sampleCode))
})

test("兑换超时或中断后重试直接从当日机器人记录恢复兑换，不重复点击机器人", async t => {
  const directory = await mkdtemp(join(tmpdir(), "keyruo-recover-test-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const fixedNow = Date.parse("2026-12-22T02:00:00Z")
  const serverSec = Math.floor(fixedNow / 1000)
  let clicks = 0
  let redeemAttempts = 0
  let currentHistory = [{ id: menuMsg.id, incoming: { ...menuMsg, date: serverSec - 1000 } }]

  const checker = telegramCheckin(directory, {
    now: () => fixedNow,
    timeoutMs: 500,
    pollMs: 10,
    connect: async () => ({
      userId: "17",
      serverTime: async () => serverSec,
      history: async () => currentHistory,
      click: async () => {
        clicks++
        currentHistory = [
          { id: 1200, incoming: { id: 1200, text: claimText, date: serverSec + 2, buttons: [] } },
          ...currentHistory,
        ]
        return undefined
      },
      close: async () => {},
    }),
  })

  const credentials = { apiId: 12345, apiHash: "a".repeat(32), session: packed(), userId: "17", proxy: "" }
  const failedFirst = await checker.run(credentials, {
    accountScope: "u1",
    redeem: async () => { redeemAttempts++; throw new Error("network cut") },
    redeemHistory: async () => [],
  })
  assert.equal(failedFirst.outcome, "failed")
  assert.equal(clicks, 1)
  assert.equal(redeemAttempts, 1)

  // Retry immediately recovers from pending_redeem + today's bot message WITHOUT clicking again!
  const recovered = await checker.run(credentials, {
    accountScope: "u1",
    redeem: async code => { redeemAttempts++; assert.equal(code, sampleCode); return { type: "balance", credit: 100 } },
    redeemHistory: async () => [],
  })
  assert.equal(recovered.outcome, "claimed")
  assert.equal(recovered.credit, 100)
  assert.equal(clicks, 1)
  assert.equal(redeemAttempts, 2)
})

test("端到端插件验证：网站 keyruo.com 与 API 网关 api.keyruo.com 分离、会话登录、分组路由及签到兑换", async t => {
  const directory = await mkdtemp(join(tmpdir(), "keyruo-plugin-test-"))
  t.after(() => rm(directory, { recursive: true, force: true }))

  let balance = 50
  let dedicatedBalance = 0
  const redeemedCodes = []
  const panelCalls = []
  const apiCalls = []

  const panelServer = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const bodyText = Buffer.concat(chunks).toString()
    const body = bodyText ? JSON.parse(bodyText) : undefined
    const url = new URL(req.url, "http://127.0.0.1")
    panelCalls.push({ method: req.method, path: url.pathname, headers: req.headers, body })
    res.setHeader("content-type", "application/json")

    if (url.pathname === "/api/v1/settings/public") {
      return res.end(JSON.stringify({
        code: 0,
        data: {
          turnstile_enabled: false,
          tencent_captcha_enabled: false,
          aliyun_captcha_enabled: false,
          login_agreement_enabled: false,
          totp_enabled: true,
        },
      }))
    }
    if (url.pathname === "/api/v1/auth/login") {
      return res.end(JSON.stringify({
        code: 0,
        data: {
          access_token: "{{SECRET_3f5k6j5e}}",
          refresh_token: "{{SECRET_3a3df4k5}}",
          expires_in: 3600,
          user: { id: 42, email: "user@keyruo.test" },
        },
      }))
    }
    if (url.pathname === "/api/v1/auth/me") {
      return res.end(JSON.stringify({ code: 0, data: { id: 42, email: "user@keyruo.test", balance, dedicated_balance: dedicatedBalance } }))
    }
    if (url.pathname === "/api/v1/groups/available") {
      return res.end(JSON.stringify({
        code: 0,
        data: [
          { id: 1, name: "Default", status: "active", platform: "openai", rate_multiplier: 1 },
          { id: 2, name: "Discount", status: "active", platform: "openai", rate_multiplier: 0.5 },
        ],
      }))
    }
    if (url.pathname === "/api/v1/keys") {
      return res.end(JSON.stringify({
        code: 0,
        data: {
          page: 1,
          page_size: 100,
          total: 2,
          pages: 1,
          items: [
            { id: 10, key: "sk-kr-g1", group_id: 1, status: "active" },
            { id: 11, key: "sk-kr-g2", group_id: 2, status: "active" },
          ],
        },
      }))
    }
    if (url.pathname === "/api/v1/redeem/history") {
      return res.end(JSON.stringify({ code: 0, data: { items: redeemedCodes, total: redeemedCodes.length } }))
    }
    if (url.pathname === "/api/v1/redeem" && req.method === "POST") {
      balance += 100
      redeemedCodes.push({ id: 1, type: "balance", value: 100, code: body.code })
      return res.end(JSON.stringify({ code: 0, data: { type: "balance", value: 100, new_balance: balance, message: "兑换成功" } }))
    }
    res.statusCode = 404
    res.end(JSON.stringify({ message: "not found" }))
  })

  const apiServer = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const bodyText = Buffer.concat(chunks).toString()
    const body = bodyText ? JSON.parse(bodyText) : undefined
    const url = new URL(req.url, "http://127.0.0.1")
    apiCalls.push({ method: req.method, path: url.pathname, auth: req.headers.authorization, body })
    res.setHeader("content-type", "application/json")

    if (url.pathname === "/v1/models") {
      if (req.headers.authorization === "Bearer sk-kr-g2") {
        return res.end(JSON.stringify({ data: [{ id: "gpt-6-astra", display_name: "GPT-6 Astra" }] }))
      }
      if (req.headers.authorization === "Bearer sk-kr-g1") {
        return res.end(JSON.stringify({ data: [{ id: "gpt-6.1-sol", display_name: "GPT-6.1 Sol" }] }))
      }
      res.statusCode = 401
      return res.end(JSON.stringify({ code: "INVALID_API_KEY", message: "Invalid API key" }))
    }
    if (url.pathname === "/v1/usage") {
      return res.end(JSON.stringify({
        balance,
        unit: "USD",
        usage: { total: { actual_cost: 12.5 }, today: { actual_cost: 1.25, requests: 3, total_tokens: 900 } },
      }))
    }
    if (url.pathname === "/v1/responses") {
      return res.end(JSON.stringify({ id: "resp_1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }] }))
    }
    res.statusCode = 404
    res.end(JSON.stringify({ message: "not found" }))
  })

  await Promise.all([
    new Promise(r => panelServer.listen(0, "127.0.0.1", r)),
    new Promise(r => apiServer.listen(0, "127.0.0.1", r)),
  ])
  t.after(() => {
    panelServer.closeAllConnections(); panelServer.close()
    apiServer.closeAllConnections(); apiServer.close()
  })

  const panelOrigin = `http://127.0.0.1:${panelServer.address().port}`
  const apiBase = `http://127.0.0.1:${apiServer.address().port}/v1`

  const bot = { id: 9043183295n, accessHash: 9n, bot: true, username: "keyruobot" }
  const nowSec = Math.floor(Date.now() / 1000)
  let botClicked = false
  t.mock.method(TelegramClient.prototype, "connect", async () => {})
  t.mock.method(TelegramClient.prototype, "destroy", async () => {})
  t.mock.method(TelegramClient.prototype, "invoke", async request => {
    if (request instanceof Api.users.GetUsers) return [{ className: "User", id: 17n }]
    if (request instanceof Api.contacts.ResolveUsername) return { peer: new Api.PeerUser({ userId: bot.id }), users: [bot] }
    if (request instanceof Api.help.GetConfig) return { date: nowSec }
    if (request instanceof Api.messages.GetHistory) {
      const msgs = [
        {
          className: "Message",
          id: 100,
          date: nowSec - 600,
          peerId: new Api.PeerUser({ userId: bot.id }),
          replyMarkup: new Api.ReplyInlineMarkup({
            rows: [new Api.KeyboardInlineButtonRow({
              buttons: [new Api.KeyboardInlineButton({ text: "✅ 每日签到", type: new Api.InlineButtonTypeCallback({ data: Buffer.from("checkin") }) })],
            })],
          }),
        },
      ]
      if (botClicked) {
        msgs.unshift({
          className: "Message",
          id: 101,
          date: nowSec + 1,
          message: claimText,
          peerId: new Api.PeerUser({ userId: bot.id }),
        })
      }
      return { messages: msgs }
    }
    if (request instanceof Api.messages.GetBotCallbackAnswer) {
      botClicked = true
      return { message: undefined }
    }
    throw new Error(`unexpected ${request.className}`)
  })

  let savedAuth
  const plugin = await KeyruoPlugin(
    { directory, client: { auth: { async set({ body }) { savedAuth = body } } } },
    { panelBaseUrl: panelOrigin, baseUrl: apiBase },
  )

  const tgBundle = JSON.stringify({ apiId: 12345, apiHash: "a".repeat(32), session: packed() })
  const pwdTgMethod = plugin.auth.methods.find(m => m.label === "邮箱密码 + Telegram 会话凭据（自动签到兑换）")
  // Note: passwordLogin checks panelBase === officialOrigin ("https://keyruo.com"), so test web-token + Telegram session method against local mock panelServer!
  const tokenTgMethod = plugin.auth.methods.find(m => m.label === "KEY RUO 网页令牌 + Telegram 会话凭据（推荐签到）")
  assert.ok(pwdTgMethod)
  assert.ok(tokenTgMethod)

  const loginRes = await tokenTgMethod.authorize({
    accessToken: JSON.stringify({ access_token: "{{SECRET_3f5k6j5e}}", refresh_token: "{{SECRET_3a3df4k5}}", expires_at: Date.now() + 3600_000 }),
    telegramSession: tgBundle,
  })
  assert.equal(loginRes.type, "success", loginRes.error)
  savedAuth = { type: "oauth", ...loginRes }

  const catalog = await plugin.provider.models({ models: {} }, { auth: savedAuth })
  assert.deepEqual(Object.keys(catalog), ["gpt-6.1-sol", "gpt-6-astra"])

  const loader = await plugin.auth.loader(async () => savedAuth)
  const resp = await loader.fetch(`${apiBase}/responses`, {
    method: "POST",
    body: JSON.stringify({ model: "gpt-6-astra", input: "Hi" }),
  })
  assert.equal(resp.status, 200)
  assert.equal(apiCalls.at(-1).auth, "Bearer sk-kr-g2")

  const checkinRes = await plugin.auth.checkin(async () => savedAuth)
  assert.equal(checkinRes.outcome, "claimed", checkinRes.message)
  assert.equal(checkinRes.credit, 100)
  assert.equal(balance, 150)
  assert.equal(panelCalls.filter(c => c.path === "/api/v1/redeem").length, 1)
  assert.equal(panelCalls.find(c => c.path === "/api/v1/redeem").body.code, sampleCode)

  const usageCard = await plugin.auth.usage(async () => savedAuth)
  assert.equal(usageCard.balance, "150.00 USD")
  assert.equal(usageCard.windows.find(w => w.name === "专属额度"), undefined)
  assert.match(usageCard.windows.find(w => w.name === "Telegram 签到").display, /今日已签到并完成兑换/)

  dedicatedBalance = 25
  const usageWithDedicated = await plugin.auth.usage(async () => savedAuth)
  assert.equal(usageWithDedicated.windows.find(w => w.name === "专属额度")?.balance, 25)
})

test("parseSession 解析裸令牌与 JSON", () => {
  assert.equal(parseSession("tok-1", "ref-1").access_token, "tok-1")
  assert.throws(() => parseSession(""), /access_token/)
})

test("@keyruobot 返回 BOT_RESPONSE_TIMEOUT 时自动重试一次且持续离线不锁死全天，恢复后同日可正常领码兑换", async t => {
  const directory = await mkdtemp(join(tmpdir(), "keyruo-timeout-test-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const fixedNow = Date.parse("2026-12-22T02:30:00Z")
  const serverSec = Math.floor(fixedNow / 1000)
  let botOnline = false
  let clicks = 0
  let currentHistory = [{ id: menuMsg.id, incoming: { ...menuMsg, date: serverSec - 1000 } }]

  const checker = telegramCheckin(directory, {
    now: () => fixedNow,
    timeoutMs: 120,
    pollMs: 10,
    connect: async () => ({
      userId: "17",
      serverTime: async () => serverSec,
      history: async () => currentHistory,
      click: async () => {
        clicks++
        if (!botOnline) {
          throw Object.assign(new Error("A timeout occurred while fetching data from the bot."), {
            errorMessage: "BOT_RESPONSE_TIMEOUT",
            code: 400,
          })
        }
        currentHistory = [
          { id: 1300, incoming: { id: 1300, text: claimText, date: serverSec + 3, buttons: [] } },
          ...currentHistory,
        ]
        return undefined
      },
      close: async () => {},
    }),
  })

  const credentials = { apiId: 12345, apiHash: "a".repeat(32), session: packed(), userId: "17", proxy: "" }
  const first = await checker.run(credentials, {
    accountScope: "u1",
    redeem: async () => ({ type: "balance", credit: 100 }),
    redeemHistory: async () => [],
  })
  assert.equal(first.outcome, "failed")
  assert.match(first.message, /BOT_RESPONSE_TIMEOUT/)
  assert.equal(clicks, 2)

  // Bot comes back online on the same day -> immediate retry succeeds instead of being locked until midnight!
  botOnline = true
  const second = await checker.run(credentials, {
    accountScope: "u1",
    redeem: async code => { assert.equal(code, sampleCode); return { type: "balance", credit: 100 } },
    redeemHistory: async () => [],
  })
  assert.equal(second.outcome, "claimed")
  assert.equal(second.credit, 100)
  assert.equal(clicks, 3)
})

test("单次瞬时 BOT_RESPONSE_TIMEOUT 同轮自动补点成功；手机端重复点击产生「已签到」时仍优先兑换当日兑换码", async t => {
  const directory = await mkdtemp(join(tmpdir(), "keyruo-transient-test-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const fixedNow = Date.parse("2026-12-22T03:15:00Z")
  const serverSec = Math.floor(fixedNow / 1000)
  let clicks = 0
  let currentHistory = [{ id: menuMsg.id, incoming: { ...menuMsg, date: serverSec - 500 } }]

  const checker = telegramCheckin(directory, {
    now: () => fixedNow,
    timeoutMs: 200,
    pollMs: 10,
    connect: async () => ({
      userId: "17",
      serverTime: async () => serverSec,
      history: async () => currentHistory,
      click: async () => {
        clicks++
        if (clicks === 1) {
          throw Object.assign(new Error("timeout"), { errorMessage: "BOT_RESPONSE_TIMEOUT", code: 400 })
        }
        currentHistory = [
          { id: 1400, incoming: { id: 1400, text: claimText, date: serverSec + 2, buttons: [] } },
          ...currentHistory,
        ]
        return ""
      },
      close: async () => {},
    }),
  })

  const credentials = { apiId: 12345, apiHash: "a".repeat(32), session: packed(), userId: "17", proxy: "" }
  const res = await checker.run(credentials, {
    accountScope: "u-transient",
    redeem: async code => { assert.equal(code, sampleCode); return { type: "balance", credit: 100 } },
    redeemHistory: async () => [],
  })
  assert.equal(res.outcome, "claimed")
  assert.equal(clicks, 2)

  // Phone user clicked twice: newer message is alreadyText, older message on the same day has claimText!
  const dualHistory = [
    { id: 1502, incoming: { id: 1502, text: alreadyText, date: serverSec + 20, buttons: [] } },
    { id: 1501, incoming: { id: 1501, text: claimText, date: serverSec + 10, buttons: [] } },
    { id: menuMsg.id, incoming: { ...menuMsg, date: serverSec - 500 } },
  ]
  let dualClicks = 0
  let dualRedeems = 0
  const dualChecker = telegramCheckin(directory, {
    now: () => fixedNow,
    timeoutMs: 120,
    pollMs: 10,
    connect: async () => ({
      userId: "17",
      serverTime: async () => serverSec,
      history: async () => dualHistory,
      click: async () => { dualClicks++; return "" },
      close: async () => {},
    }),
  })
  const dualRes = await dualChecker.run(credentials, {
    accountScope: "u-dual",
    redeem: async code => { dualRedeems++; assert.equal(code, sampleCode); return { type: "balance", credit: 100 } },
    redeemHistory: async () => [],
  })
  assert.equal(dualRes.outcome, "claimed")
  assert.equal(dualClicks, 0)
  assert.equal(dualRedeems, 1)
})
