import { createHash, randomUUID } from "node:crypto"
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { telegramTransport } from "./telegram-client.mjs"

const DAY = 86_400_000
const SHANGHAI_OFFSET = 8 * 3_600_000
const RETRY = 10 * 60_000
const CODE_HEX = /^[0-9a-f]{32}$/i
const CLAIM_RECEIPT =
  /^签到成功！\+((?:0|[1-9][0-9]{0,8})) 积分（连续 ([1-9][0-9]{0,5}) 天）\s+你的 \d+ 积分兑换码：\s*([0-9a-f]{32})\b/iu
const ALREADY_RECEIPT = /^今天已经签到过了，明天再来[。！!]?(?:\s*当前连续签到：(\d+)\s*天)?$/u
const matchesCheckinButton = button => /每日签到/.test(button.label) && button.data === "636865636b696e"
const sanitizeBotNotice = text =>
  String(text ?? "")
    .replace(/[0-9a-f]{32}/gi, "<已脱敏>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)

export function shanghaiDay(ms = Date.now()) {
  const shifted = new Date(ms + SHANGHAI_OFFSET)
  const y = shifted.getUTCFullYear()
  const m = shifted.getUTCMonth()
  const d = shifted.getUTCDate()
  const start = Date.UTC(y, m, d) - SHANGHAI_OFFSET
  const pad = value => String(value).padStart(2, "0")
  return {
    date: `${y}-${pad(m + 1)}-${pad(d)}`,
    start,
    resetsAt: start + DAY,
  }
}

export function parseBotReply(text) {
  if (typeof text !== "string") return undefined
  const trimmed = text.trim()
  if (!trimmed || trimmed.length > 512) return undefined
  const claimed = CLAIM_RECEIPT.exec(trimmed)
  if (claimed) {
    return {
      kind: "claimed",
      points: Number(claimed[1]),
      streak: Number(claimed[2]),
      code: claimed[3].toLowerCase(),
    }
  }
  const already = ALREADY_RECEIPT.exec(trimmed)
  if (already) {
    return {
      kind: "already",
      ...(already[1] !== undefined ? { streak: Number(already[1]) } : {}),
    }
  }
  return undefined
}

const codeHashOf = code => createHash("sha256").update(code.toLowerCase()).digest("hex")

const alreadyUsedRedeemError = error => {
  const code = String(error?.code ?? "").toUpperCase()
  const message = String(error?.message ?? "")
  return (
    [400, 409].includes(error?.status) &&
    (/USED|REDEEMED|ALREADY/.test(code) || /已使用|已被使用|已兑换|already\s+(?:used|redeemed)/i.test(message))
  )
}

async function load(file) {
  try {
    const state = JSON.parse(await readFile(file, "utf8"))
    if (
      state?.version !== 1 ||
      !Number.isSafeInteger(state.until) ||
      state.until <= 0 ||
      !["pending_bot", "pending_redeem", "claimed", "already", "bot_timeout", "failed", "limited"].includes(state.result)
    ) {
      throw new Error()
    }
    return state
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw new Error("Telegram 签到记录不可读")
  }
}

async function store(file, state) {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    const handle = await open(temp, "wx", 0o600)
    try {
      await handle.writeFile(JSON.stringify({ version: 1, ...state }))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temp, file)
  } finally {
    await unlink(temp).catch(() => {})
  }
}

function held(state, now) {
  if (!state || state.until <= now) return undefined
  // Allow live chat-history inspection/recovery for pending_redeem, bot_timeout, or legacy failed states
  if (state.result === "pending_redeem" || state.result === "bot_timeout" || state.result === "failed") return undefined
  if (state.result === "claimed" || state.result === "already") {
    return {
      outcome: "done",
      until: state.until,
      ...(Number.isSafeInteger(state.streak) ? { streak: state.streak } : {}),
      message: `今日已签到并完成兑换${Number.isSafeInteger(state.streak) ? ` · 连续 ${state.streak} 天` : ""}`,
    }
  }
  if (state.result === "limited") return { outcome: "inactive", until: state.until, message: "Telegram 限流，等待下次签到" }
  return { outcome: "failed", until: state.until, message: "上一轮签到状态未确认，今日不会重复点击" }
}

const isBotTimeoutError = error =>
  error?.errorMessage === "BOT_RESPONSE_TIMEOUT" ||
  error?.constructor?.name === "BotResponseTimeoutError" ||
  /BOT_RESPONSE_TIMEOUT/i.test(String(error?.message ?? ""))

function findMenu(rows) {
  return rows
    .map(row => row.incoming)
    .filter(Boolean)
    .sort((a, b) => b.id - a.id)
    .find(item => item.buttons.filter(matchesCheckinButton).length === 1)
}

function findDayReply(rows, dayStartSec, minId = 0) {
  const incoming = rows
    .map(row => row.incoming)
    .filter(item => item && item.id > minId && Number.isSafeInteger(item.date) && item.date >= dayStartSec)
    .sort((a, b) => b.id - a.id)
  let fallbackAlready
  for (const item of incoming) {
    const parsed = parseBotReply(item.text)
    if (!parsed) continue
    if (parsed.kind === "claimed") return { messageId: item.id, ...parsed }
    fallbackAlready ??= { messageId: item.id, ...parsed }
  }
  return fallbackAlready
}

async function historyMatchesCode(fetchHistory, code) {
  if (typeof fetchHistory !== "function" || !CODE_HEX.test(code)) return undefined
  try {
    const items = await fetchHistory()
    const normalized = code.toLowerCase()
    const matched = items.find(
      item => typeof item?.code === "string" && item.code.toLowerCase() === normalized,
    )
    if (!matched) return undefined
    const value = Number(matched.value)
    return { credit: Number.isFinite(value) && value >= 0 ? value : undefined }
  } catch {
    return undefined
  }
}

export function telegramCheckin(
  directory,
  { connect = telegramTransport, now = Date.now, timeoutMs = 45_000, pollMs = 1_500, maxAttempts = 2 } = {},
) {
  const root = directory && join(directory, "keyruo-telegram-checkin")
  const active = new Map()

  function fileOf(credentials, accountScope = "") {
    if (!root || !/^[1-9]\d{0,15}$/.test(credentials?.userId)) {
      throw new Error("Telegram 签到账号或本地状态目录未准备好")
    }
    const key = createHash("sha256").update(JSON.stringify([credentials.userId, accountScope])).digest("hex")
    return join(root, `${key}.json`)
  }

  async function redeemCode({ code, points, streak, until, file, redeem, redeemHistory, signal }) {
    const hash = codeHashOf(code)
    if (typeof redeemHistory === "function") {
      const existing = await historyMatchesCode(() => redeemHistory(signal), code)
      if (existing) {
        await store(file, { until, result: "already", codeHash: hash, ...(streak ? { streak } : {}) }).catch(() => {})
        return {
          outcome: "done",
          until,
          ...(streak ? { streak } : {}),
          message: `今日已签到且兑换码已入账${streak ? `，连续 ${streak} 天` : ""}`,
        }
      }
    }
    await store(file, {
      until,
      result: "pending_redeem",
      codeHash: hash,
      ...(Number.isFinite(points) ? { points } : {}),
      ...(streak ? { streak } : {}),
    })
    try {
      const receipt = await redeem(code, signal)
      await store(file, {
        until,
        result: "claimed",
        codeHash: hash,
        credit: receipt.credit,
        ...(streak ? { streak } : {}),
      }).catch(() => {})
      return {
        outcome: "claimed",
        credit: receipt.credit,
        until,
        ...(streak ? { streak } : {}),
        message: `Telegram 签到并兑换成功，到账 $${receipt.credit.toFixed(2)}${streak ? `，连续 ${streak} 天` : ""}`,
      }
    } catch (error) {
      if (alreadyUsedRedeemError(error)) {
        await store(file, { until, result: "already", codeHash: hash, ...(streak ? { streak } : {}) }).catch(() => {})
        return {
          outcome: "done",
          until,
          ...(streak ? { streak } : {}),
          message: `今日已签到（兑换码已使用）${streak ? `，连续 ${streak} 天` : ""}`,
        }
      }
      const verified = await historyMatchesCode(() => redeemHistory?.(signal), code)
      if (verified && verified.credit !== undefined) {
        await store(file, {
          until,
          result: "claimed",
          codeHash: hash,
          credit: verified.credit,
          ...(streak ? { streak } : {}),
        }).catch(() => {})
        return {
          outcome: "claimed",
          credit: verified.credit,
          until,
          ...(streak ? { streak } : {}),
          message: `Telegram 签到并兑换成功，到账 $${verified.credit.toFixed(2)}${streak ? `，连续 ${streak} 天` : ""}`,
        }
      }
      return {
        outcome: "failed",
        until: now() + RETRY,
        ...(streak ? { streak } : {}),
        message: `已获取 @keyruobot 签到兑换码，但网站兑换失败：${error?.message ?? "请稍后重试"}`,
      }
    }
  }

  async function run(credentials, { accountScope = "", redeem, redeemHistory } = {}, file) {
    if (typeof redeem !== "function") throw new Error("缺少 KEY RUO 网站兑换函数")
    let connection, lock, prepared
    const lockPath = `${file}.lock`
    const signal = AbortSignal.timeout(timeoutMs)
    try {
      const currentNow = now()
      const previousState = await load(file)
      const previous = held(previousState, currentNow)
      if (previous) return previous

      await mkdir(root, { recursive: true })
      try { lock = await open(lockPath, "wx", 0o600) }
      catch (error) {
        if (error.code === "EEXIST") return { outcome: "inactive", until: now() + RETRY, message: "Telegram 签到任务正在运行或上次未正常结束" }
        throw error
      }

      const reloaded = await load(file)
      const current = held(reloaded, now())
      if (current) return current

      connection = await connect(credentials, signal)
      if (connection.userId !== credentials.userId) {
        const day = shanghaiDay(now())
        return { outcome: "failed", until: day.resetsAt, message: "Telegram 会话所属账号已改变" }
      }

      const serverSec = await connection.serverTime()
      if (!Number.isSafeInteger(serverSec) || serverSec <= 0) throw new Error("无法读取 Telegram 服务端时间")
      const day = shanghaiDay(serverSec * 1000)
      const dayStartSec = Math.floor(day.start / 1000)
      const until = day.resetsAt

      let history = await connection.history()
      // If today's claim code is already sitting in @keyruobot chat history (e.g. pending_redeem recovery or manual click), redeem/verify it without clicking again!
      const existingToday = findDayReply(history, dayStartSec, 0)
      if (existingToday?.kind === "claimed") {
        return await redeemCode({
          code: existingToday.code,
          points: existingToday.points,
          streak: existingToday.streak,
          until,
          file,
          redeem,
          redeemHistory,
          signal,
        })
      }
      if (existingToday?.kind === "already") {
        await store(file, { until, result: "already", ...(existingToday.streak ? { streak: existingToday.streak } : {}) }).catch(() => {})
        return {
          outcome: "done",
          until,
          ...(existingToday.streak ? { streak: existingToday.streak } : {}),
          message: `今日已在 @keyruobot 签到${existingToday.streak ? `，连续 ${existingToday.streak} 天` : ""}`,
        }
      }

      let menu = findMenu(history)
      if (!menu && typeof connection.sendStart === "function") {
        const beforeStart = Math.max(0, ...history.map(row => row.id))
        await connection.sendStart()
        const waitMenuDeadline = Date.now() + Math.min(12_000, timeoutMs)
        while (!menu && Date.now() < waitMenuDeadline) {
          await wait(pollMs, undefined, { signal })
          history = await connection.history()
          const freshClaim = findDayReply(history, dayStartSec, beforeStart)
          if (freshClaim?.kind === "claimed") {
            return await redeemCode({
              code: freshClaim.code,
              points: freshClaim.points,
              streak: freshClaim.streak,
              until,
              file,
              redeem,
              redeemHistory,
              signal,
            })
          }
          menu = findMenu(history)
        }
      }

      const floor = Math.max(0, ...history.map(row => row.id))
      if (!Number.isSafeInteger(floor) || !menu) {
        return { outcome: "ineligible", until: now() + RETRY, message: "请先在 Telegram 私聊 @keyruobot 发送 /start 打开「✅ 每日签到」菜单" }
      }

      const hardDeadline = Date.now() + timeoutMs
      const remainingMs = () => hardDeadline - Date.now()

      signal.throwIfAborted()
      await store(file, { until, result: "pending_bot" })
      prepared = until
      signal.throwIfAborted()

      let confirmed
      let callbackTimedOut = false
      let unrecognizedToast = ""
      const totalAttempts = Math.max(1, maxAttempts)

      for (let attempt = 1; attempt <= totalAttempts && !confirmed && !signal.aborted; attempt++) {
        if (attempt > 1) {
          const latestRows = await connection.history()
          confirmed = findDayReply(latestRows, dayStartSec, 0)
          if (confirmed) break
          menu = findMenu(latestRows) ?? menu
          if (remainingMs() <= pollMs * 2) break
        }

        let callbackToast
        callbackTimedOut = false
        try {
          callbackToast = await connection.click(menu.id)
        } catch (error) {
          if (!isBotTimeoutError(error)) throw error
          callbackTimedOut = true
        }

        confirmed = parseBotReply(callbackToast)
        const rawToast = typeof callbackToast === "string" ? callbackToast.trim() : ""
        if (!confirmed && rawToast) unrecognizedToast = sanitizeBotNotice(rawToast)

        const reserveRatio = attempt < totalAttempts ? 0.45 : 1
        const budgetSlice = attempt < totalAttempts
          ? Math.floor(remainingMs() * reserveRatio)
          : Math.max(0, remainingMs() - Math.min(pollMs, 250))
        const capMs = unrecognizedToast ? 3_000 : callbackTimedOut ? 5_000 : 12_000
        const waitDeadline = Date.now() + Math.max(0, Math.min(capMs, budgetSlice))

        try {
          while (!confirmed && Date.now() < waitDeadline && !signal.aborted) {
            const rows = await connection.history()
            confirmed = findDayReply(rows, dayStartSec, 0)
            if (!confirmed && typeof connection.edited === "function") {
              const edited = await connection.edited(menu.id)
              if (edited?.id === menu.id && edited.text !== menu.text && Number.isSafeInteger(edited.editedAt) && edited.editedAt >= serverSec) {
                confirmed = parseBotReply(edited.text)
              }
            }
            if (!confirmed && Date.now() < waitDeadline) await wait(pollMs, undefined, { signal })
          }
        } catch (pollError) {
          if (!callbackTimedOut && pollError?.name !== "AbortError") throw pollError
        }

        if (unrecognizedToast && !confirmed) break
      }

      if (!confirmed) {
        const retryAt = now() + RETRY
        await store(file, { until: retryAt, result: "bot_timeout" }).catch(() => {})
        return {
          outcome: "failed",
          until: retryAt,
          message: unrecognizedToast
            ? `@keyruobot 返回提示：${unrecognizedToast}`
            : callbackTimedOut
              ? "@keyruobot 机器人当前无响应（BOT_RESPONSE_TIMEOUT），请稍后重试"
              : "@keyruobot 签到未在超时前收到机器人回复，请稍后重试",
        }
      }

      if (confirmed.kind === "already") {
        await store(file, { until, result: "already", ...(confirmed.streak ? { streak: confirmed.streak } : {}) }).catch(() => {})
        return {
          outcome: "done",
          until,
          ...(confirmed.streak ? { streak: confirmed.streak } : {}),
          message: `今日已签到${confirmed.streak ? `，连续 ${confirmed.streak} 天` : ""}`,
        }
      }

      return await redeemCode({
        code: confirmed.code,
        points: confirmed.points,
        streak: confirmed.streak,
        until,
        file,
        redeem,
        redeemHistory,
        signal,
      })
    } catch (error) {
      const seconds = error?.seconds
      if (/^(?:FloodWaitError|FloodPremiumWaitError)$/.test(error?.constructor?.name) && Number.isSafeInteger(seconds) && seconds > 0) {
        const until = Math.max(prepared ?? 0, now() + Math.min(seconds * 1000, 6 * DAY))
        if (lock) await store(file, { until, result: "limited" }).catch(() => {})
        return { outcome: "inactive", until, message: "Telegram 限流，等待下次签到" }
      }
      if (prepared) {
        await store(file, { until: prepared, result: "failed" }).catch(() => {})
        return { outcome: "failed", until: prepared, message: "签到结果未确认，今日不会重复点击" }
      }
      return { outcome: "failed", until: now() + RETRY, message: "Telegram 签到暂不可用，请检查会话、连接和本地状态" }
    } finally {
      try { await connection?.close() } catch {}
      if (lock) {
        await lock.close().catch(() => {})
        await unlink(lockPath).catch(() => {})
      }
    }
  }

  return {
    async run(credentials, options = {}) {
      const file = fileOf(credentials, options.accountScope)
      if (active.has(file)) return active.get(file)
      const task = run(credentials, options, file)
      active.set(file, task)
      try { return await task } finally { active.delete(file) }
    },
    async status(credentials, accountScope = "") {
      const state = await load(fileOf(credentials, accountScope))
      if (state && state.until > now()) {
        if (state.result === "pending_redeem") {
          return { message: "已领兑换码，待自动兑换入账", until: now() + RETRY }
        }
        if (state.result === "bot_timeout" || state.result === "failed") {
          return { message: "@keyruobot 暂未响应，待重试", until: Math.min(state.until, now() + RETRY) }
        }
      }
      return held(state, now()) ?? { message: "已连接 @keyruobot，今日可签到兑换", resetsAt: shanghaiDay(now()).resetsAt }
    },
  }
}
