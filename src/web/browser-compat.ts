/**
 * 浏览器非安全上下文（如局域网 HTTP `http://192.168.x.x:4317`）兼容工具：
 * - `randomId`：优先 `crypto.randomUUID()`，缺失时用 `crypto.getRandomValues` 构造 RFC 4122 v4 UUID，
 *   最后兜底 Math.random，避免在非 HTTPS/非 localhost 局域网地址发消息或建 tab 时抛 TypeError。
 * - `copyText`：优先 `navigator.clipboard.writeText()`（保留权限拒绝时的原样抛错），
 *   仅在非安全上下文缺失 `navigator.clipboard` 时降级 `document.execCommand('copy')`。
 */

/**
 * 生成 RFC 4122 v4 UUID 字符串，兼容局域网 HTTP 非安全上下文。
 */
export function randomId(): string {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof cryptoApi?.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * 写入文本到剪贴板：存在 `navigator.clipboard.writeText` 时直接调用，
 * 仅在其缺失（如局域网 HTTP 非安全上下文）时降级到离屏 textarea + `execCommand('copy')`。
 */
export async function copyText(text: string): Promise<void> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    await navigator.clipboard.writeText(text)
    return
  }
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') {
    throw new Error('Clipboard unavailable')
  }
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.style.position = 'fixed'
  textarea.style.top = '-9999px'
  textarea.style.left = '-9999px'
  textarea.style.opacity = '0'
  const activeElement: unknown = document.activeElement
  const active = activeElement !== null && typeof activeElement === 'object' && 'focus' in activeElement && typeof activeElement.focus === 'function'
    ? (activeElement as { focus(): void })
    : null
  document.body.appendChild(textarea)
  try {
    textarea.focus()
    textarea.select()
    textarea.setSelectionRange(0, textarea.value.length)
    if (!document.execCommand('copy')) throw new Error('Clipboard unavailable')
  } finally {
    textarea.remove()
    active?.focus()
  }
}
