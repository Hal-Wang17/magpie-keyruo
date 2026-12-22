import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile, rm } from "node:fs/promises"
import { dirname, join } from "node:path"

export const CACHE_NAME = "chatflowsai-turn-limits.json"
export const CACHE_TTL = 60 * 60 * 1000
const writing = new Map()

export function limitScope(baseUrl, key, model, metric) {
  const gateway = new URL(baseUrl)
  return createHash("sha256").update(JSON.stringify([gateway.origin + gateway.pathname.replace(/\/+$/, ""), key, model, metric])).digest("hex")
}

export function turnFeedback(payload) {
  const error = payload?.response?.error ?? payload?.error ?? payload
  if (error?.code !== "session_turn_limit_exceeded") return undefined
  const text = typeof error.message === "string" ? error.message : ""
  const metric = /模型|model\s+(turns?|rounds?|replies|responses?)/i.test(text) ? "model" : "user"
  for (const field of ["max_model_turns", "model_turn_limit", "max_turns", "turn_limit", "limit"]) {
    const value = error[field]
    const number = typeof value === "number" || typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN
    if (Number.isSafeInteger(number) && number > 0) return { metric: field.includes("model") ? "model" : metric, limit: number }
  }
  const patterns = [
    /(?:上限|限制)\s*(?:为|是|[:：])?\s*(\d+)\s*轮/gi,
    /\b(?:limit|maximum|max)\s*(?:of|is|:|=)?\s*(\d+)\s*(?:model\s+)?(?:turns?|rounds?)\b/gi,
  ]
  const ceilings = patterns.flatMap(pattern => [...text.matchAll(pattern)].map(match => Number(match[1])))
  if (ceilings.length) return ceilings.every(value => value > 0 && value === ceilings[0]) ? { metric, limit: ceilings[0] } : undefined
  const reported = metric === "model"
    ? [...text.matchAll(/(?:模型\s*(?:已\s*)?回复\s*(\d+)\s*轮|reached\s+(\d+)\s+model\s+(?:turns?|rounds?))/gi)]
    : [...text.matchAll(/(?:已满\s*(\d+)\s*轮|reached\s+(\d+)\s+(?:turns?|rounds?))/gi)]
  const numbers = reported.map(match => Number(match[1] ?? match[2]))
  if (!numbers.length || !numbers.every(value => Number.isSafeInteger(value) && value > 0 && value === numbers[0])) return undefined
  return metric === "model" ? { metric, rejectedAt: numbers[0] } : { metric, limit: numbers[0] }
}

export async function readLimits(file, now = Date.now()) {
  try {
    const text = await readFile(file, "utf8")
    if (text.length > 1024 * 1024) return {}
    const data = JSON.parse(text)
    if (data.version !== 1 || !data.entries || typeof data.entries !== "object") return {}
    return Object.fromEntries(Object.entries(data.entries).filter(([scope, value]) =>
      /^[a-f0-9]{64}$/.test(scope) && ["user", "model"].includes(value?.metric) &&
      Number.isSafeInteger(value.limit) && value.limit >= (value.metric === "model" ? 0 : 1) &&
      Number.isSafeInteger(value.at) && value.at <= now && now - value.at < CACHE_TTL,
    ))
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return {}
    throw error
  }
}

export function createLimitStore(directory, now = Date.now) {
  const file = directory ? join(directory, CACHE_NAME) : undefined
  const memory = new Map()
  const usable = entry => entry && entry.at <= now() && now() - entry.at < CACHE_TTL
  const choose = (first, second) => {
    if (!usable(first)) return second
    if (!usable(second)) return first
    return first.limit <= second.limit ? first : second
  }
  return {
    async get(scope) {
      const stored = file ? (await readLimits(file, now()).catch(() => ({})))[scope] : undefined
      const entry = choose(memory.get(scope), stored)
      if (!usable(entry)) return undefined
      memory.set(scope, entry)
      return entry.limit
    },
    async remember(scope, metric, limit) {
      const proposed = { metric, limit, at: now() }
      const entry = choose(memory.get(scope), proposed)
      memory.set(scope, entry)
      if (!file) return
      const preceding = writing.get(file) ?? Promise.resolve()
      const save = preceding.catch(() => {}).then(async () => {
        const entries = await readLimits(file, now())
        entries[scope] = choose(entries[scope], entry)
        await mkdir(dirname(file), { recursive: true })
        const temporary = `${file}.${randomUUID()}.tmp`
        try {
          await writeFile(temporary, JSON.stringify({ version: 1, entries }) + "\n", { mode: 0o600, flag: "wx" })
          await rename(temporary, file)
          memory.set(scope, choose(memory.get(scope), entries[scope]))
        } finally {
          await rm(temporary, { force: true })
        }
      })
      writing.set(file, save)
      try { await save } catch { /* 缓存写失败不影响当前请求已经学到的预算。 */ }
      finally { if (writing.get(file) === save) writing.delete(file) }
    },
  }
}
