import { createTelegramClient, normalizeSession, telegramIdentity } from "./telegram-client.mjs"
import { openTelegramLoginPage } from "./telegram-login-page.mjs"

function failure(error, signal) {
  if (signal.aborted) return signal.reason?.name === "TimeoutError" ? "Telegram 登录已超时，请重新发起" : "Telegram 登录已取消"
  if (error?.errorMessage === "API_ID_INVALID") return "Telegram 拒绝了 API ID 或 API Hash，请核对后重试"
  if (error?.errorMessage === "PHONE_CODE_EXPIRED") return "Telegram 验证码已过期，请重新发起登录"
  if (["PHONE_NUMBER_INVALID", "PHONE_NUMBER_BANNED"].includes(error?.errorMessage)) return "Telegram 未接受这个手机号，请在官方客户端核对"
  if (/No account is registered/.test(error?.message)) return "这个手机号尚未注册 Telegram 账号"
  if (/requires a payment|requires a login email|Unexpected code delivery|RECAPTCHA_CHECK_/.test(error?.message)) return "Telegram 要求在官方客户端完成此项验证，请完成后使用扫码登录"
  if (error?.code === 420) return "Telegram 要求稍后再试，请等待后重新登录"
  if (["Telegram 账号身份不匹配", "KEY RUO 机器人身份核验失败"].includes(error?.message)) return error.message
  return "Telegram 授权未完成，请检查网络或 SOCKS5 代理后重新登录"
}

export function loginPhone(values) {
  if (!values.telegramLoginMode || values.telegramLoginMode === "qr") return undefined
  const phone = String(values.telegramPhone ?? "").trim()
  if (values.telegramLoginMode !== "phone" || !/^\+[1-9]\d{6,14}$/.test(phone)) throw new Error("请填写含国家区号的 Telegram 手机号")
  return phone
}

async function signIn(app, account, page, signal, phone) {
  let client, abort, connected = false, complete = false
  try {
    signal.throwIfAborted()
    const { Api } = await import("teleproto")
    client = await createTelegramClient(app, "")
    signal.throwIfAborted()
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
    })
    const authorize = async () => {
      await client.connect()
      connected = true
      if (signal.aborted) await client.destroy().catch(() => {})
      signal.throwIfAborted()
      const application = { apiId: app.apiId, apiHash: app.apiHash }
      const callbacks = {
        password: page.password,
        onError(error) {
          signal.throwIfAborted()
          if (["PASSWORD_HASH_INVALID", "PHONE_CODE_INVALID", "EMAIL_VERIFY_CODE_INVALID", "CODE_INVALID"].includes(error.errorMessage)) return false
          throw error
        },
      }
      if (phone) {
        await client.signInUser(application, {
          ...callbacks,
          phoneNumber: phone,
          phoneCode: (_viaApp, info) => page.code(info?.type),
          emailVerification: () => page.code("email"),
        })
      } else {
        await client.signInUserWithQrCode(application, { ...callbacks, abortSignal: signal, qrCode: page.showQr })
      }
      signal.throwIfAborted()
      const expectedUser = /^(\d+)@telegram-connect\.invalid$/i.exec(account.accountId)?.[1]
      const invoke = request => client.invoke(request, undefined, { signal, maxRetryCount: 0 })
      const { userId } = await telegramIdentity(invoke, Api, expectedUser)
      return { ...app, userId, session: normalizeSession(client.session.save()) }
    }
    const telegram = await Promise.race([authorize(), cancelled])
    signal.throwIfAborted()
    complete = true
    return { ...account, telegram }
  } catch (error) {
    return { type: "failed", error: failure(error, signal) }
  } finally {
    if (abort) signal.removeEventListener("abort", abort)
    page.finish(complete)
    if (client && connected && !complete) {
      const { Api } = await import("teleproto")
      await client.invoke(new Api.auth.LogOut(), undefined, { signal: AbortSignal.timeout(3000), maxRetryCount: 0 }).catch(() => {})
    }
    await client?.destroy().catch(() => {})
  }
}

export async function startTelegramLogin(app, account, parentSignal, phone) {
  const controller = new AbortController()
  const signals = [AbortSignal.timeout(5 * 60_000), controller.signal]
  if (parentSignal) signals.push(parentSignal)
  const signal = AbortSignal.any(signals)
  const page = await openTelegramLoginPage(signal)
  let result
  return {
    method: "auto",
    url: page.url,
    instructions: "请在运行 Magpie 的电脑上打开授权页，完成 Telegram 登录。",
    callback(_code, { signal: callbackSignal } = {}) {
      if (!result) {
        const cancel = () => controller.abort(callbackSignal.reason)
        callbackSignal?.addEventListener("abort", cancel, { once: true })
        if (callbackSignal?.aborted) cancel()
        result = signIn(app, account, page, signal, phone).finally(() => callbackSignal?.removeEventListener("abort", cancel))
      }
      return result
    },
  }
}
