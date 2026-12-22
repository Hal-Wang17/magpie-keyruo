import { turnFeedback } from "./turn-limits.mjs"

export async function inspectStream(response, remember, { peek = true, timeoutMs = 1000, maxBytes = 65536 } = {}) {
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return { response }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const chunks = []
  let text = ""
  let started = false
  let ended = false
  let feedback
  let code
  let recorded
  let pending
  let complete = false
  let bytes = 0
  const scan = (chunk, done = false) => {
    text += decoder.decode(chunk, { stream: !done }) + (done ? "\n\n" : "")
    for (;;) {
      const boundary = /\r?\n\r?\n/.exec(text)
      if (!boundary) break
      const block = text.slice(0, boundary.index)
      text = text.slice(boundary.index + boundary[0].length)
      if (block.length > maxBytes) continue
      const lines = block.split(/\r?\n/)
      const event = lines.find(line => line.startsWith("event:"))?.slice(6).trim()
      const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n")
      let value
      try { value = JSON.parse(data) } catch { continue }
      const type = value.type ?? event
      if (["response.failed", "error"].includes(type)) {
        feedback = turnFeedback(value)
        code = (value.response?.error ?? value.error ?? value).code
        ended = true
      }
      if (["response.completed", "response.incomplete"].includes(type)) ended = true
      if (type && !["response.created", "response.in_progress", "response.failed", "error", "response.completed", "response.incomplete", "ping"].includes(type)) started = true
      if (value.response?.output?.length) started = true
    }
    if (text.length > maxBytes) text = ""
  }
  const observe = async () => {
    if (!feedback || recorded === JSON.stringify(feedback)) return
    recorded = JSON.stringify(feedback)
    await remember(feedback)
  }
  try {
    const deadline = Date.now() + timeoutMs
    while (peek && !started && !ended && bytes < maxBytes && Date.now() < deadline) {
      pending = reader.read()
      let timer
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(undefined), deadline - Date.now()) })
      const chunk = await Promise.race([pending, timeout]).finally(() => clearTimeout(timer))
      if (!chunk) break
      pending = undefined
      if (chunk.done) { complete = true; scan(undefined, true); break }
      const prefix = chunk.value.subarray(0, maxBytes - bytes)
      chunks.push(prefix)
      bytes += prefix.byteLength
      scan(prefix)
      if (prefix.byteLength < chunk.value.byteLength) pending = Promise.resolve({ done: false, value: chunk.value.subarray(prefix.byteLength) })
    }
    await observe()
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    reader.releaseLock()
    throw error
  }
  const initial = peek && !started ? { feedback, code } : {}
  let queued = 0
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        if (queued < chunks.length) {
          controller.enqueue(chunks[queued++])
          return
        }
        if (complete) { reader.releaseLock(); controller.close(); return }
        const next = await (pending ?? reader.read())
        pending = undefined
        complete = next.done
        scan(next.value, complete)
        await observe()
        if (complete) { reader.releaseLock(); controller.close(); return }
        controller.enqueue(next.value)
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        reader.releaseLock()
      }
    },
    async cancel(reason) {
      await reader.cancel(reason)
      reader.releaseLock()
    },
  })
  const forwarded = new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
  for (const property of ["url", "redirected", "type"]) Object.defineProperty(forwarded, property, { value: response[property] })
  return { response: forwarded, ...initial }
}
