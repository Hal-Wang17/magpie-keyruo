import { isIP } from "node:net"

export const BOT = Object.freeze({ username: "keyruobot", id: "9043183295" })

const validID = value => /^[1-9]\d{0,15}$/.test(String(value ?? ""))
const telegramAddress = address => {
  if (isIP(address) === 6) return /^2001:(?:67c:4e8|b28:f23[d-f]):/i.test(address)
  if (isIP(address) !== 4) return false
  const [a, b, c] = address.split(".").map(Number)
  return a === 149 && b === 154 && c >= 160 && c <= 175 ||
    a === 91 && b === 108 && (c >= 4 && c <= 23 || c >= 56 && c <= 59) || a === 185 && b === 76 && c === 151
}

// Accept Telethon's packed IP format and the textual GramJS/Teleproto format.
export function normalizeSession(text) {
  if (typeof text !== "string" || !/^1[A-Za-z0-9+/_-]{338,420}={0,2}$/.test(text)) throw new Error("Telegram StringSession 格式无效")
  const raw = Buffer.from(text.slice(1), "base64")
  const dc = raw[0]
  let address, offset
  if (raw.length === 263) {
    address = [...raw.subarray(1, 5)].join(".")
    offset = 5
  } else if (raw.length === 275 && raw.readUInt16BE(1) !== 14) {
    address = Array.from({ length: 8 }, (_, i) => raw.readUInt16BE(1 + i * 2).toString(16)).join(":")
    offset = 17
  } else {
    offset = 3 + raw.readUInt16BE(1)
    address = raw.subarray(3, offset).toString("utf8")
  }
  if (!Number.isInteger(dc) || dc < 1 || dc > 5 || offset + 258 !== raw.length || !telegramAddress(address)) {
    throw new Error("Telegram 会话没有有效的生产数据中心信息")
  }
  const port = raw.readUInt16BE(offset)
  if (![80, 443, 5222].includes(port) || raw.subarray(offset + 2).every(byte => byte === 0)) throw new Error("Telegram 会话无效")
  const ip = Buffer.from(address)
  return "1" + Buffer.concat([Buffer.from([dc, 0, ip.length]), ip, raw.subarray(offset)]).toString("base64")
}

function socks(value) {
  if (!value) return undefined
  try {
    if (value.length > 512) throw new Error()
    const url = new URL(value)
    if (url.protocol !== "socks5:" || !url.hostname || !Number(url.port) || url.search || url.hash || !["", "/"].includes(url.pathname)) throw new Error()
    return {
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: Number(url.port),
      version: 5,
      username: decodeURIComponent(url.username) || undefined,
      password: decodeURIComponent(url.password) || undefined,
      timeout: 8,
    }
  } catch { throw new Error("Telegram 代理须填写 socks5://主机:端口") }
}

export const telegramAppPrompts = () => [
  { type: "text", key: "telegramApiId", message: "Telegram API ID（my.telegram.org）" },
  { type: "password", key: "telegramApiHash", message: "Telegram API Hash" },
  { type: "password", key: "telegramProxy", message: "Telegram SOCKS5 代理", placeholder: "socks5://主机:端口", optional: true },
]

export const telegramSessionInputPrompts = ({ when } = {}) => [
  {
    type: "password",
    key: "telegramSession",
    message: "Telegram 会话凭据（StringSession 或会话 JSON）",
    placeholder: "1BVts… 或 {\"apiId\":…,\"apiHash\":…,\"session\":…}",
    ...(when ? { when } : {}),
  },
  {
    type: "text",
    key: "telegramApiId",
    message: "Telegram API ID（若上方 JSON 已含可留空）",
    optional: true,
    ...(when ? { when } : {}),
  },
  {
    type: "password",
    key: "telegramApiHash",
    message: "Telegram API Hash（若上方 JSON 已含可留空）",
    optional: true,
    ...(when ? { when } : {}),
  },
  {
    type: "password",
    key: "telegramProxy",
    message: "Telegram SOCKS5 代理（可选）",
    placeholder: "socks5://主机:端口",
    optional: true,
    ...(when ? { when } : {}),
  },
]

const enabled = { key: "telegramEnabled", op: "eq", value: "yes" }
export const telegramPrompts = () => [
  {
    type: "select",
    key: "telegramEnabled",
    message: "Telegram 每日签到（@keyruobot 自动领码兑换）",
    default: "no",
    optional: true,
    options: [
      { value: "no", label: "暂不开启（仅模型与余额查询）" },
      { value: "yes", label: "填写已有 Telegram 会话凭据" },
    ],
  },
  ...telegramSessionInputPrompts({ when: enabled }),
]

export function telegramApp(values) {
  const id = String(values.telegramApiId ?? "").trim()
  const apiId = Number(id)
  const apiHash = String(values.telegramApiHash ?? "").trim()
  if (!validID(id) || !Number.isSafeInteger(apiId) || apiId > 2147483647 || !/^[a-f0-9]{32}$/i.test(apiHash)) {
    throw new Error("请填写 Telegram API ID 和 API Hash")
  }
  const proxy = String(values.telegramProxy ?? "").trim()
  socks(proxy)
  return { apiId, apiHash, proxy }
}

export function parseTelegramSessionCredentials(values) {
  const raw = String(values?.telegramSession ?? "").trim()
  if (!raw) throw new Error("请填写 Telegram 会话凭据（StringSession 或 JSON）")
  let bundle
  if (raw.startsWith("{")) {
    try { bundle = JSON.parse(raw) } catch { throw new Error("Telegram 会话凭据 JSON 格式无效") }
    if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
      throw new Error("Telegram 会话凭据 JSON 格式无效")
    }
    if (bundle.telegram && typeof bundle.telegram === "object" && !Array.isArray(bundle.telegram)) {
      bundle = bundle.telegram
    }
  }
  const idText = String(values?.telegramApiId || bundle?.apiId || bundle?.api_id || "").trim()
  const apiHash = String(values?.telegramApiHash || bundle?.apiHash || bundle?.api_hash || "").trim()
  const proxy = String(values?.telegramProxy || bundle?.proxy || bundle?.telegram_proxy || "").trim()
  const sessionText = String(bundle ? (bundle.session ?? bundle.stringSession ?? "") : raw).trim()
  const userText = String(bundle?.userId ?? bundle?.user_id ?? "").trim()
  if (userText && !validID(userText)) throw new Error("Telegram 会话凭据中的 userId 无效")
  return {
    ...telegramApp({ telegramApiId: idText, telegramApiHash: apiHash, telegramProxy: proxy }),
    session: normalizeSession(sessionText),
    ...(userText ? { userId: userText } : {}),
  }
}

export function telegramCredentials(values) {
  if (!values.telegramEnabled || values.telegramEnabled === "no") return undefined
  if (values.telegramEnabled !== "yes") throw new Error("请选择是否开启 Telegram 签到")
  return parseTelegramSessionCredentials(values)
}

function callbackButton(button) {
  const callback = button.className === "KeyboardButtonCallback" ? button :
    button.className === "KeyboardInlineButton" && button.type?.className === "InlineButtonTypeCallback" ? button.type : undefined
  if (!callback || callback.requiresPassword || !(callback.data instanceof Uint8Array)) return []
  return [{ label: button.text, data: Buffer.from(callback.data).toString("hex") }]
}

function message(row, botID) {
  if (row?.className !== "Message" || row.out || row.fwdFrom || String(row.peerId?.userId) !== botID ||
      (row.fromId && String(row.fromId.userId) !== botID) || !Number.isSafeInteger(row.id) || row.id <= 0) return undefined
  return {
    id: row.id,
    text: row.message ?? "",
    date: row.date,
    editedAt: row.editDate,
    replyTo: row.replyTo?.replyToMsgId,
    buttons: (row.replyMarkup?.rows ?? []).flatMap(row => row.buttons).flatMap(callbackButton),
  }
}

export async function createTelegramClient(credentials, session) {
  const [{ SocksTransport, TelegramClient }, { StringSession }, { Logger }] = await Promise.all([
    import("teleproto"), import("teleproto/sessions"), import("teleproto/extensions"),
  ])
  const transport = socks(credentials.proxy)
  return new TelegramClient(new StringSession(session), credentials.apiId, credentials.apiHash, {
    deviceModel: "Magpie · KEY RUO",
    timeout: 8,
    connectionRetries: 1,
    requestRetries: 1,
    autoReconnect: false,
    catchUp: false,
    floodSleepThreshold: 0,
    baseLogger: new Logger("none"),
    ...(transport ? { transport: new SocksTransport(transport) } : {}),
  })
}

export async function telegramIdentity(invoke, Api, expectedUser) {
  const [me] = await invoke(new Api.users.GetUsers({ id: [new Api.InputUserSelf()] }))
  const userId = me?.className === "User" && !me.bot && validID(me.id) ? String(me.id) : ""
  if (!userId || expectedUser && expectedUser !== userId) throw new Error("Telegram 账号身份不匹配")
  const resolved = await invoke(new Api.contacts.ResolveUsername({ username: BOT.username }))
  const bot = resolved.users.find(row => row.bot && String(row.id) === BOT.id && row.username?.toLowerCase() === BOT.username)
  if (!bot || String(resolved.peer?.userId) !== BOT.id || !bot.accessHash) throw new Error("KEY RUO 机器人身份核验失败")
  return { userId, peer: new Api.InputPeerUser({ userId: bot.id, accessHash: bot.accessHash }) }
}

export async function telegramTransport(credentials, signal) {
  const { Api } = await import("teleproto")
  const client = await createTelegramClient(credentials, normalizeSession(credentials.session))
  const close = () => { void client.destroy().catch(() => {}) }
  const invoke = request => client.invoke(request, undefined, { signal, maxRetryCount: 0 })
  signal.addEventListener("abort", close, { once: true })
  try {
    signal.throwIfAborted()
    await client.connect()
    const { userId, peer } = await telegramIdentity(invoke, Api, credentials.userId)
    return {
      userId,
      async history() {
        const result = await invoke(new Api.messages.GetHistory({ peer, limit: 25, offsetId: 0, offsetDate: 0, addOffset: 0, maxId: 0, minId: 0, hash: 0n }))
        return (result.messages ?? []).map(row => ({ id: row.id, incoming: message(row, BOT.id) }))
      },
      async edited(id) {
        const result = await invoke(new Api.messages.GetMessages({ id: [new Api.InputMessageID({ id })] }))
        return message(result.messages?.find(row => row.id === id), BOT.id)
      },
      async serverTime() { return (await invoke(new Api.help.GetConfig())).date },
      async sendStart() {
        const randomId = BigInt.asIntN(64, (BigInt(Date.now()) << 20n) ^ BigInt(Math.floor(Math.random() * 0x100000)))
        await invoke(new Api.messages.SendMessage({ peer, message: "/start", randomId }))
      },
      async click(id) {
        return (await invoke(new Api.messages.GetBotCallbackAnswer({ peer, msgId: id, data: Buffer.from("checkin") }))).message
      },
      async close() {
        signal.removeEventListener("abort", close)
        await client.destroy().catch(() => {})
      },
    }
  } catch (error) {
    signal.removeEventListener("abort", close)
    await client.destroy().catch(() => {})
    throw error
  }
}

export async function verifyTelegram(credentials, signal, connect = telegramTransport) {
  const deadline = AbortSignal.timeout(20_000)
  let connection
  try {
    connection = await connect(credentials, signal ? AbortSignal.any([signal, deadline]) : deadline)
    return { ...credentials, userId: connection.userId }
  } catch {
    throw new Error("无法验证 Telegram 会话或连接 @keyruobot，请检查会话、API 凭据和代理")
  } finally { await connection?.close() }
}
