import { createHash } from "node:crypto"

const LOGIN_GATES = ["turnstile_enabled", "tencent_captcha_enabled", "aliyun_captcha_enabled", "login_agreement_enabled"]
const LOGIN_CHALLENGES = ["requires_2fa", "requires_captcha", "requires_login_agreement", "requires_totp", "requires_passkey", "totp_required"]
const REFRESH_CODES = new Set([
  "INVALID_REFRESH_TOKEN", "REFRESH_TOKEN_INVALID", "REFRESH_TOKEN_EXPIRED", "REFRESH_TOKEN_REVOKED",
  "AUTH_SESSION_REVOKED", "SESSION_REVOKED", "INVALID_GRANT",
])
const REFRESH_MESSAGES = new Set([
  "invalid refresh token", "refresh token expired", "refresh token revoked", "refresh token is invalid",
  "refresh token has expired", "refresh token has been revoked", "refresh token is invalid or expired",
  "invalid or expired refresh token",
])

export const passwordPrompts = () => [
  { type: "text", key: "email", message: "网站登录邮箱" },
  { type: "password", key: "password", message: "网站密码（用于会话失效后自动登录）" },
  { type: "password", key: "apiKey", message: "API Key（可选，留空复用或创建）", optional: true },
]

const emailOf = value => typeof value === "string" ? value.trim().toLowerCase() : ""
const validEmail = value => value.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(value)
const validPassword = value => typeof value === "string" && !!value && value.length <= 1024
const token = value => typeof value === "string" && /^[!-~]{1,16384}$/.test(value)
const uidOf = value => Number.isSafeInteger(value?.id) && value.id > 0 ? value.id : undefined
const expired = message => Object.assign(new Error(message), { status: 401, signIn: "expired" })

export function tokenSession(data) {
  const access = data?.access_token
  const refresh = data?.refresh_token
  if (!token(access) || !token(refresh)) throw new Error("网站没有返回完整的新会话")
  const now = Date.now()
  const ttl = Number.isFinite(data.expires_in) && data.expires_in > 0 ? now + data.expires_in * 1000 : Infinity
  let jwt = Infinity
  try {
    const exp = JSON.parse(Buffer.from(access.split(".")[1], "base64url").toString()).exp
    if (Number.isFinite(exp) && exp > 0) jwt = exp * 1000
  } catch {}
  const expires = Math.min(ttl, jwt)
  if (!Number.isSafeInteger(expires) || expires <= now) throw new Error("网站没有返回有效的会话有效期")
  return { panelToken: access, refresh, expires }
}

export function passwordLogin(panel, panelBase, officialOrigin) {
  return async (values, signal, expected) => {
    if (panelBase !== officialOrigin) throw new Error("邮箱密码登录仅支持官方网站")
    const email = emailOf(values.email)
    const password = values.password
    if (!validEmail(email) || !validPassword(password)) throw new Error("请填写网站登录邮箱和密码")
    if (expected && (expected.origin !== officialOrigin || expected.email !== email || !uidOf(expected))) {
      throw expired("保存的网页登录身份无效，请重新添加账号")
    }
    let settings
    try { settings = await panel("/settings/public", { signal }) }
    catch { throw new Error("无法读取网站登录设置，请稍后再试") }
    if (!settings || typeof settings !== "object") throw new Error("无法读取网站登录设置，请稍后再试")
    if (LOGIN_GATES.some(flag => settings[flag] !== false)) {
      throw expired("网站要求额外验证，请在浏览器登录")
    }
    let data
    try { data = await panel("/auth/login", { method: "POST", body: { email, password }, signal }) }
    catch (error) {
      if ([400, 401, 403].includes(error.status)) throw expired("网站拒绝密码登录，请核对邮箱、密码或使用浏览器登录")
      throw new Error("网站登录暂时失败，请稍后再试")
    }
    if (LOGIN_CHALLENGES.some(flag => data?.[flag] !== undefined && data[flag] !== false) || data?.temp_token) {
      throw expired("网站要求额外验证，请在浏览器登录")
    }
    const session = tokenSession(data)
    let profile
    try { profile = await panel("/auth/me", { token: session.panelToken, signal }) }
    catch { throw new Error("新会话未能核验账号身份，请稍后再试") }
    const id = uidOf(profile)
    if (!id || emailOf(profile.email) !== email || (expected && expected.id !== id) ||
        (data.user && (uidOf(data.user) !== id || emailOf(data.user.email) !== email))) {
      throw expired("新会话与添加时的账号不一致，请重新登录")
    }
    return { session, profile, saved: { password, webLogin: { origin: officialOrigin, id, email } } }
  }
}

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const sessionID = auth => digest([auth?.accountId, auth?.key ?? auth?.access, auth?.panelToken, auth?.refresh, auth?.expires, auth?.webLogin, auth?.password])
const parts = auth => ({ panelToken: auth.panelToken, refresh: auth.refresh, expires: auth.expires })
function remember(map, id, value) {
  map.set(id, value)
  if (map.size > 128) map.delete(map.keys().next().value)
}

function rejectedRefresh(error) {
  return [400, 401, 403].includes(error?.status) &&
    (REFRESH_CODES.has(String(error.code ?? "").toUpperCase()) || REFRESH_MESSAGES.has(String(error.message ?? "").trim().toLowerCase()))
}

export function webSessions({ provider, client, renew, login }) {
  const pending = new Map()
  const replacements = new Map()
  const retryLogin = new Map()
  function latest(auth) {
    let current = auth
    for (let hop = 0; hop < 128; hop++) {
      const patch = replacements.get(sessionID(current))
      if (!patch || patch.expires <= Date.now()) break
      const next = { ...current, ...patch }
      if (sessionID(next) === sessionID(current)) return next
      current = next
    }
    return current
  }

  async function renewSession(auth, signal) {
    const current = latest(auth)
    if (current !== auth) return parts(current)
    const id = sessionID(auth)
    if (pending.has(id)) return pending.get(id)
    const task = (async () => {
      let patch
      if (auth.refresh) {
        try { patch = tokenSession(await renew(auth.refresh, signal)) }
        catch (error) {
          if (!rejectedRefresh(error)) throw new Error("网页令牌续期暂时失败，登录信息已保留")
        }
      }
      if (!patch) {
        if (!auth.webLogin || !validPassword(auth.password)) throw expired("网页会话已过期，请重新登录")
        const loginID = digest([auth.webLogin, auth.password])
        const hold = retryLogin.get(loginID)
        if (hold && hold.until > Date.now()) throw hold.error
        try {
          const result = await login({ email: auth.webLogin.email, password: auth.password }, signal, auth.webLogin)
          patch = result.session
          retryLogin.delete(loginID)
        } catch (error) {
          remember(retryLogin, loginID, { until: Date.now() + 15 * 60_000, error })
          throw error
        }
      }
      patch = parts(patch)
      remember(replacements, id, patch)
      return patch
    })()
    pending.set(id, task)
    try { return await task } finally { pending.delete(id) }
  }

  async function saveSession(auth, patch) {
    if (!client?.auth?.set) return
    if (typeof client.auth.lock === "function") {
      let locked = false
      await client.auth.lock({ path: { id: provider } }, async current => {
        locked = true
        const stored = current ?? auth
        if (sessionID(stored) !== sessionID(auth) && sessionID(stored) !== sessionID({ ...auth, ...patch })) {
          throw new Error("账号凭据已更改，请重新执行操作")
        }
        await client.auth.set({ path: { id: provider }, body: { ...stored, ...patch } })
      })
      if (locked) return
    }
    const record = await client.auth.get?.({ path: { id: provider } })
    const stored = record?.data ?? auth
    if (sessionID(stored) !== sessionID(auth) && sessionID(stored) !== sessionID({ ...auth, ...patch })) {
      throw new Error("账号凭据已更改，请重新执行操作")
    }
    await client.auth.set({ path: { id: provider }, body: { ...stored, ...patch } })
  }

  async function withSession(auth, run, signal) {
    const current = latest(auth)
    try { return await run(current.panelToken) }
    catch (error) {
      if (error?.status !== 401) throw error
      const patch = await renewSession(current, signal)
      await saveSession(auth, patch)
      return await run(patch.panelToken)
    }
  }

  return { latest, withSession, refresh: auth => auth?.refresh || auth?.webLogin ? renewSession(auth) : undefined }
}
