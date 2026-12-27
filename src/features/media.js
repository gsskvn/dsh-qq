/**
 * SSRF-hardened media downloader, lightweight GIF frame inspector/contact-sheet
 * builder, and forwarded chat record (`chat_history` / `ark`) formatter.
 *
 * Security invariants:
 * - Only HTTPS URLs on allowlisted Tencent/QQ media suffixes are downloaded.
 * - IP literals, IPv6 literals, localhost, credentials, and HTTP redirects are rejected.
 * - Hard size (20MB) and timeout (20s) limits; only `image/*` responses accepted.
 */

import { randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { isIP } from 'node:net'
import { join, resolve, sep } from 'node:path'
import { deflateSync } from 'node:zlib'

export const ALLOWED_MEDIA_SUFFIXES = [
  '.qq.com',
  '.qq.com.cn',
  '.myqcloud.com',
  '.qcloud.com',
  '.gtimg.cn',
  '.gtimg.com',
  '.qpic.cn',
  '.qqmail.com',
]
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024
export const MEDIA_TIMEOUT_MS = 20_000
export const MAX_FILE_DOWNLOAD_BYTES = 50 * 1024 * 1024
export const FILE_DOWNLOAD_TIMEOUT_MS = 60_000
export const MAX_GIF_PIXELS = 4096 * 4096
export const MAX_GIF_FRAMES_SCAN = 200

const FACE_RE = /<faceType=\d+[^>]*>/g
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|avif)$/i
const VOICE_EXT_RE = /\.(silk|amr|mp3|wav|ogg|m4a)$/i
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const ILLEGAL_FILENAME_RE = /[<>:"/\\|?*\x00-\x1f]/g

export function isVoiceAttachment(att) {
  if (!att || typeof att !== 'object') return false
  const ct = String(att.content_type || '').toLowerCase()
  const fname = String(att.filename || att.name || '')
  return (
    ct === 'voice'
    || ct.startsWith('audio/')
    || Boolean(att.voice_wav_url)
    || Boolean(att.asr_refer_text)
    || (!ct && VOICE_EXT_RE.test(fname))
  )
}

export function isImageAttachment(att) {
  if (!att || typeof att !== 'object') return false
  if (isVoiceAttachment(att)) return false
  const ct = String(att.content_type || '').toLowerCase()
  if (ct.startsWith('image/')) return true
  if (ct) return false
  const fname = String(att.filename || att.name || '')
  return Boolean(att.url) && (!fname || IMAGE_EXT_RE.test(fname))
}

export function isFileAttachment(att) {
  if (!att || typeof att !== 'object') return false
  if (isImageAttachment(att) || isVoiceAttachment(att)) return false
  const ct = String(att.content_type || '').toLowerCase()
  return Boolean(att.url || att.filename || att.name || ct)
}

export function sanitizeInboundFilename(rawName) {
  const raw = String(rawName || '')
  const segments = raw.split(/[\\/]+/)
  let name = String(segments[segments.length - 1] || '')
    .replace(ILLEGAL_FILENAME_RE, '_')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim()
  if (!name) return 'attachment.bin'

  const dotIdx = name.lastIndexOf('.')
  let stem = name
  let ext = ''
  if (dotIdx > 0 && name.length - dotIdx <= 20) {
    stem = name.slice(0, dotIdx).trim().replace(/\.+$/g, '')
    ext = name.slice(dotIdx).trim()
  }
  if (!stem) {
    stem = 'attachment'
    ext = ext || '.bin'
  }
  if (WINDOWS_RESERVED_RE.test(stem)) {
    stem = `_${stem}`
  }
  const maxStemLen = Math.max(1, 120 - ext.length)
  if (stem.length > maxStemLen) {
    stem = stem.slice(0, maxStemLen).trim().replace(/\.+$/g, '') || 'attachment'
  }
  return `${stem}${ext}`
}

function formatFileTimestamp(nowMs) {
  const d = new Date(nowMs)
  const yyyy = d.getFullYear()
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}`
}

function formatByteSize(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
  return `${(n / (1024 * 1024)).toFixed(2)}MB`
}

function splitNameExt(safeName) {
  const dotIdx = safeName.lastIndexOf('.')
  if (dotIdx > 0 && safeName.length - dotIdx <= 20) {
    return { stem: safeName.slice(0, dotIdx), ext: safeName.slice(dotIdx) }
  }
  return { stem: safeName, ext: '' }
}

function buildUniqueDestPath(destRoot, prefix, cleanName) {
  const rootWithSep = destRoot.endsWith(sep) ? destRoot : destRoot + sep
  const { stem, ext } = splitNameExt(cleanName)
  for (let i = 1; i <= 9999; i += 1) {
    const suffix = i === 1 ? '' : `-${i}`
    const candidateName = `${prefix}_${stem}${suffix}${ext}`
    const candidatePath = resolve(destRoot, candidateName)
    if (!candidatePath.startsWith(rootWithSep)) {
      throw new Error('FILE_PATH_ESCAPE')
    }
    if (!existsSync(candidatePath)) {
      return { savedName: candidateName, finalPath: candidatePath }
    }
  }
  throw new Error('FILE_NAME_COLLISION')
}

export async function downloadSafeFile(rawUrl, destDir, {
  filename = '',
  declaredSize = 0,
  fetchImpl = globalThis.fetch,
  maxBytes = MAX_FILE_DOWNLOAD_BYTES,
  timeoutMs = FILE_DOWNLOAD_TIMEOUT_MS,
  extraSuffixes = [],
  nowFn = Date.now,
} = {}) {
  const safeUrl = assertSafeMediaUrl(rawUrl, extraSuffixes)
  const declared = Number(declaredSize) || 0
  if (declared > maxBytes) {
    throw new Error(`FILE_TOO_LARGE: ${declared}`)
  }

  const destRoot = resolve(String(destDir || ''))
  if (!destRoot) throw new Error('FILE_MISSING_DEST_DIR')
  mkdirSync(destRoot, { recursive: true })

  const cleanName = sanitizeInboundFilename(filename)
  const displayName = String(filename || '').trim() || cleanName
  const prefix = formatFileTimestamp(nowFn())
  const { savedName, finalPath } = buildUniqueDestPath(destRoot, prefix, cleanName)
  const partPath = join(destRoot, `.part-${process.pid}-${randomBytes(6).toString('hex')}`)

  const controller = new AbortController()
  const h = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof h.unref === 'function') h.unref()
  let fd = null
  let total = 0
  try {
    const res = await fetchImpl(safeUrl, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
      headers: { 'User-Agent': 'dsh-qq/1.0' },
    })
    if (!res.ok) throw new Error(`FILE_HTTP_${res.status}`)
    const contentType = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase()
    const clen = Number(res.headers?.get?.('content-length') || 0)
    if (clen > maxBytes) throw new Error(`FILE_TOO_LARGE: ${clen}`)

    fd = openSync(partPath, 'w')
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const buf = Buffer.from(value)
        total += buf.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`FILE_TOO_LARGE: >${maxBytes}`)
        }
        if (buf.byteLength > 0) writeSync(fd, buf)
      }
    } else {
      const ab = await res.arrayBuffer()
      const buf = Buffer.from(ab)
      if (buf.byteLength > maxBytes) {
        throw new Error(`FILE_TOO_LARGE: ${buf.byteLength}`)
      }
      total = buf.byteLength
      if (total > 0) writeSync(fd, buf)
    }
    if (total === 0) throw new Error('FILE_EMPTY')
    closeSync(fd)
    fd = null
    renameSync(partPath, finalPath)
    return { path: finalPath, filename: displayName, savedName, size: total, contentType }
  } catch (err) {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* ignore */ }
      fd = null
    }
    rmSync(partPath, { force: true })
    if (err?.name === 'AbortError') {
      throw new Error(`FILE_TIMEOUT: ${timeoutMs}ms`)
    }
    throw err
  } finally {
    clearTimeout(h)
  }
}

export async function downloadFiles(attachments = [], {
  destDir,
  maxFiles = 3,
  maxBytes = MAX_FILE_DOWNLOAD_BYTES,
  timeoutMs = FILE_DOWNLOAD_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  logger = null,
  nowFn = Date.now,
} = {}) {
  const saved = []
  const failed = []
  const seen = new Set()
  const files = []
  for (const a of Array.isArray(attachments) ? attachments : []) {
    if (!isFileAttachment(a)) continue
    const dedupeKey = a.url ? `url:${a.url}` : ''
    if (dedupeKey && seen.has(dedupeKey)) continue
    if (dedupeKey) seen.add(dedupeKey)
    files.push(a)
    if (files.length >= maxFiles) break
  }

  for (const att of files) {
    const rawName = String(att.filename || att.name || '').trim() || 'attachment.bin'
    if (!att.url) {
      failed.push({ filename: rawName, reason: '缺少下载链接' })
      logger?.warn?.(`file download skipped (${rawName}): missing url`)
      continue
    }
    let host = '?'
    try { host = new URL(att.url).hostname } catch { /* keep '?' */ }
    try {
      const item = await downloadSafeFile(att.url, destDir, {
        filename: rawName,
        declaredSize: att.size,
        fetchImpl,
        maxBytes,
        timeoutMs,
        nowFn,
      })
      saved.push(item)
      logger?.info?.(`file saved: ${item.savedName} (${formatByteSize(item.size)}, host=${host})`)
    } catch (err) {
      const reason = String(err?.message || err)
      failed.push({ filename: rawName, reason })
      logger?.warn?.(`file download failed (${rawName}, host=${host}, size=${Number(att.size) || 0}): ${reason}`)
    }
  }
  return { saved, failed }
}

export function formatInboundFilesNotice({ saved = [], failed = [] } = {}) {
  if (!saved.length && !failed.length) return ''
  const lines = []
  for (const item of saved) {
    lines.push(`对方发来文件「${item.filename}」（${formatByteSize(item.size)}），已保存到：${item.path}，可直接读取`)
  }
  for (const item of failed) {
    lines.push(`对方发来文件「${item.filename}」，自动下载失败（${item.reason}）`)
  }
  return `（系统信息，不用回应：${lines.join('；')}）`
}

export function extractQuotedFileAttachments(raw, maxFiles = 3, depth = 0, out = [], seen = new Set()) {
  if (!raw || typeof raw !== 'object' || depth > 3 || out.length >= maxFiles) return out
  const elems = Array.isArray(raw.msg_elements) ? raw.msg_elements : []
  for (const el of elems) {
    if (!el || typeof el !== 'object') continue
    for (const att of Array.isArray(el.attachments) ? el.attachments : []) {
      if (out.length >= maxFiles) return out
      if (!isFileAttachment(att)) continue
      const key = att.url ? `url:${att.url}` : `name:${att.filename || att.name || ''}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push(att)
    }
    for (const key of ['reply_msg', 'ref_msg', 'message_reference']) {
      const ref = el[key]
      if (!ref || typeof ref !== 'object') continue
      for (const att of Array.isArray(ref.attachments) ? ref.attachments : []) {
        if (out.length >= maxFiles) return out
        if (!isFileAttachment(att)) continue
        const dkey = att.url ? `url:${att.url}` : `name:${att.filename || att.name || ''}`
        if (seen.has(dkey)) continue
        seen.add(dkey)
        out.push(att)
      }
      extractQuotedFileAttachments(ref, maxFiles, depth + 1, out, seen)
    }
    extractQuotedFileAttachments(el, maxFiles, depth + 1, out, seen)
  }
  return out
}

export function assertSafeMediaUrl(rawUrl, extraSuffixes = []) {
  let u
  try {
    u = new URL(String(rawUrl || ''))
  } catch {
    throw new Error('UNSAFE_MEDIA_URL: invalid URL')
  }
  if (u.protocol !== 'https:') {
    throw new Error(`UNSAFE_MEDIA_URL: protocol "${u.protocol}" rejected (https only)`)
  }
  if (u.username || u.password) {
    throw new Error('UNSAFE_MEDIA_URL: embedded credentials rejected')
  }
  const rawHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  // Normalize a single trailing FQDN dot (RFC 4343), rejecting malformed `..` or empty labels.
  const host = rawHost.endsWith('.') ? rawHost.slice(0, -1) : rawHost
  if (!host || host.split('.').some((label) => label === '')) {
    throw new Error(`UNSAFE_MEDIA_URL: malformed host "${rawHost}"`)
  }
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`UNSAFE_MEDIA_URL: host "${host}" rejected`)
  }
  if (isIP(host) !== 0 || host.includes(':')) {
    throw new Error(`UNSAFE_MEDIA_URL: IP literal "${host}" rejected`)
  }
  const allowed = [...ALLOWED_MEDIA_SUFFIXES, ...extraSuffixes.map((s) => String(s).toLowerCase())]
  const ok = allowed.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))
  if (!ok) {
    throw new Error(`UNSAFE_MEDIA_URL: host "${host}" not in allowlist`)
  }
  if (u.hostname.endsWith('.')) u.hostname = u.hostname.slice(0, -1)
  return u.toString()
}

export function detectImageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return { ext: '.png', mime: 'image/png' }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { ext: '.jpg', mime: 'image/jpeg' }
  if (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a') {
    return { ext: '.gif', mime: 'image/gif' }
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' }
  }
  return null
}

export async function downloadSafeImage(rawUrl, {
  fetchImpl = globalThis.fetch,
  maxBytes = MAX_MEDIA_BYTES,
  timeoutMs = MEDIA_TIMEOUT_MS,
  extraSuffixes = [],
} = {}) {
  const safeUrl = assertSafeMediaUrl(rawUrl, extraSuffixes)
  const controller = new AbortController()
  const h = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof h.unref === 'function') h.unref()
  try {
    const res = await fetchImpl(safeUrl, {
      method: 'GET',
      redirect: 'error',
      signal: controller.signal,
    })
    if (!res.ok) throw new Error(`MEDIA_HTTP_${res.status}`)
    const ctype = String(res.headers?.get?.('content-type') || '').toLowerCase()
    if (ctype && !ctype.startsWith('image/')) {
      throw new Error(`MEDIA_BAD_CONTENT_TYPE: ${ctype}`)
    }
    const clen = Number(res.headers?.get?.('content-length') || 0)
    if (clen > maxBytes) throw new Error(`MEDIA_TOO_LARGE: ${clen}`)

    const chunks = []
    let total = 0
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`MEDIA_TOO_LARGE: >${maxBytes}`)
        }
        chunks.push(Buffer.from(value))
      }
    } else {
      const ab = await res.arrayBuffer()
      if (ab.byteLength > maxBytes) throw new Error(`MEDIA_TOO_LARGE: ${ab.byteLength}`)
      chunks.push(Buffer.from(ab))
    }
    const data = Buffer.concat(chunks)
    const fmt = detectImageFormat(data)
    if (!fmt) throw new Error('MEDIA_INVALID_SIGNATURE')
    return { data, ...fmt, url: safeUrl }
  } finally {
    clearTimeout(h)
  }
}

async function toDshImageBlock({ data, mime, name, attachmentsService, logger, analysis = false }) {
  if (attachmentsService && typeof attachmentsService.saveImages === 'function') {
    const refs = await attachmentsService.saveImages([{ data, mediaType: mime, name }])
    const ref = Array.isArray(refs) ? refs[0] : refs
    if (!ref) {
      logger?.warn?.('attachments.saveImages returned empty ref')
      return null
    }
    logger?.debug?.(`image saved as attachment: ${ref.attachmentId} (${ref.bytes || data.length}B)`)
    return analysis ? { type: 'image', attachment: ref, analysis: true } : { type: 'image', attachment: ref }
  }
  // Fallback for offline tests without DSH host attachments service.
  const block = {
    type: 'image',
    mediaType: mime,
    data: data.toString('base64'),
  }
  if (analysis) block.analysis = true
  return block
}

export async function downloadImages(attachments = [], {
  maxImages = 4,
  fetchImpl = globalThis.fetch,
  logger = null,
  gifFrames = false,
  gifFrameCount = 4,
  gifFrameWidth = 320,
  attachmentsService = null,
} = {}) {
  const originals = []
  const blocks = []
  const seen = new Set()
  const imgs = []
  for (const a of Array.isArray(attachments) ? attachments : []) {
    if (!a || !a.url) continue
    if (a.content_type && !String(a.content_type).toLowerCase().startsWith('image/')) continue
    if (seen.has(a.url)) continue
    seen.add(a.url)
    imgs.push(a)
    if (imgs.length >= maxImages) break
  }

  for (const att of imgs) {
    try {
      const item = await downloadSafeImage(att.url, { fetchImpl })
      originals.push(item)
      const mainBlock = await toDshImageBlock({
        data: item.data,
        mime: item.mime,
        name: att.filename || att.name,
        attachmentsService,
        logger,
      })
      if (mainBlock) blocks.push(mainBlock)

      if (gifFrames && item.ext === '.gif') {
        const info = inspectGif(item.data, { maxFrames: gifFrameCount, maxWidth: gifFrameWidth })
        if (info && info.frameCount > 1 && info.contactSheetPng) {
          const sheetBlock = await toDshImageBlock({
            data: info.contactSheetPng,
            mime: 'image/png',
            name: 'gif-frames.png',
            attachmentsService,
            logger,
            analysis: true,
          })
          if (sheetBlock) blocks.push(sheetBlock)
        }
      }
    } catch (err) {
      logger?.warn?.(`image download skipped: ${err?.message || err}`)
    }
  }
  return { originals, blocks }
}

/**
 * Recursively collect image attachment URLs from quoted messages inside `msg_elements[]`.
 * Handles both direct `el.attachments[]` (real QQ Bot API) and nested wrapper keys.
 */
export function extractQuotedImageUrls(raw, maxImages = 4, depth = 0, out = [], seen = new Set()) {
  if (!raw || typeof raw !== 'object' || depth > 3 || out.length >= maxImages) return out
  const elems = Array.isArray(raw.msg_elements) ? raw.msg_elements : []
  for (const el of elems) {
    if (!el || typeof el !== 'object') continue
    for (const att of Array.isArray(el.attachments) ? el.attachments : []) {
      if (out.length >= maxImages) return out
      if (!att?.url) continue
      if (att.content_type && !String(att.content_type).toLowerCase().startsWith('image/')) continue
      if (seen.has(att.url)) continue
      seen.add(att.url)
      out.push(att.url)
    }
    for (const key of ['reply_msg', 'ref_msg', 'message_reference']) {
      const ref = el[key]
      if (!ref || typeof ref !== 'object') continue
      for (const att of Array.isArray(ref.attachments) ? ref.attachments : []) {
        if (out.length >= maxImages) return out
        if (!att?.url) continue
        if (att.content_type && !String(att.content_type).toLowerCase().startsWith('image/')) continue
        if (seen.has(att.url)) continue
        seen.add(att.url)
        out.push(att.url)
      }
      extractQuotedImageUrls(ref, maxImages, depth + 1, out, seen)
    }
    extractQuotedImageUrls(el, maxImages, depth + 1, out, seen)
  }
  return out
}

/**
 * Zero-dependency GIF LZW decompressor.
 * Returns pixel color indices of length `width * height`, or null on corrupt input.
 */
function lzwDecode(minCodeSize, compressed, pixelCount) {
  if (minCodeSize < 2 || minCodeSize > 11 || !compressed?.length) return null
  const clearCode = 1 << minCodeSize
  const eoiCode = clearCode + 1
  const out = new Int32Array(pixelCount)
  let outPos = 0

  let bitBuf = 0
  let bitCount = 0
  let bytePos = 0
  let codeSize = minCodeSize + 1
  let codeMask = (1 << codeSize) - 1

  const prefix = new Int32Array(4096)
  const suffix = new Uint8Array(4096)
  const stack = new Uint8Array(4097)
  let nextCode = eoiCode + 1
  let prevCode = -1
  let firstChar = 0

  const resetDict = () => {
    codeSize = minCodeSize + 1
    codeMask = (1 << codeSize) - 1
    nextCode = eoiCode + 1
    prevCode = -1
  }
  resetDict()

  while (outPos < pixelCount) {
    while (bitCount < codeSize) {
      if (bytePos >= compressed.length) return outPos > 0 ? out : null
      bitBuf |= compressed[bytePos++] << bitCount
      bitCount += 8
    }
    const code = bitBuf & codeMask
    bitBuf >>>= codeSize
    bitCount -= codeSize

    if (code === clearCode) {
      resetDict()
      continue
    }
    if (code === eoiCode) break

    let stackTop = 0
    let cur = code
    if (prevCode === -1) {
      if (cur >= clearCode) return null
      out[outPos++] = cur
      prevCode = cur
      firstChar = cur
      continue
    }
    if (cur >= nextCode) {
      if (cur > nextCode) return null
      stack[stackTop++] = firstChar
      cur = prevCode
    }
    while (cur >= clearCode) {
      if (cur >= 4096 || stackTop >= 4096) return null
      stack[stackTop++] = suffix[cur]
      cur = prefix[cur]
    }
    firstChar = cur
    stack[stackTop++] = cur

    while (stackTop > 0 && outPos < pixelCount) {
      out[outPos++] = stack[--stackTop]
    }

    if (nextCode < 4096) {
      prefix[nextCode] = prevCode
      suffix[nextCode] = firstChar
      nextCode += 1
      if (nextCode === (1 << codeSize) && codeSize < 12) {
        codeSize += 1
        codeMask = (1 << codeSize) - 1
      }
    }
    prevCode = code
  }
  return out
}

function readSubBlocks(buf, pos) {
  const chunks = []
  while (pos < buf.length) {
    const len = buf[pos++]
    if (len === 0) break
    if (pos + len > buf.length) return { data: Buffer.concat(chunks), next: buf.length }
    chunks.push(buf.subarray(pos, pos + len))
    pos += len
  }
  return { data: Buffer.concat(chunks), next: pos }
}

function encodeRgbPng(width, height, rgb) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride
    raw[rowOff] = 0
    rgb.copy(raw, rowOff + 1, y * width * 3, (y + 1) * width * 3)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Pure-JS GIF87a/89a LZW frame decoder & vertical contact-sheet PNG builder.
 * Strictly fail-soft: returns `contactSheetPng: null` if decoding fails
 * (NEVER sends fake placeholder swatches to Vision!).
 */
export function inspectGif(buf, { maxFrames = 4, maxWidth = 320 } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 13) return null
  const sig = buf.subarray(0, 6).toString('ascii')
  if (sig !== 'GIF87a' && sig !== 'GIF89a') return null

  const width = buf.readUInt16LE(6)
  const height = buf.readUInt16LE(8)
  if (!width || !height || width * height > MAX_GIF_PIXELS) {
    return null
  }
  const packed = buf[10]
  const hasGct = (packed & 0x80) !== 0
  const gctCount = hasGct ? (1 << ((packed & 0x07) + 1)) : 0
  const gctOffset = 13
  const gctSize = gctCount * 3
  if (gctOffset + gctSize > buf.length) return null

  const canvas = Buffer.alloc(width * height * 3, 255) // white background for transparent regions
  let prevCanvas = null
  const frames = []
  let pos = gctOffset + gctSize
  let gce = { transparent: -1, disposal: 0 }
  let decodeFailed = false

  while (pos < buf.length && frames.length < MAX_GIF_FRAMES_SCAN) {
    const b = buf[pos++]
    if (b === 0x3b) break // Trailer
    if (b === 0x21) {
      const label = buf[pos++]
      if (label === 0xf9 && pos + 5 <= buf.length) {
        const blockSize = buf[pos++]
        if (blockSize >= 4) {
          const flags = buf[pos]
          const disposal = (flags >> 2) & 0x07
          const hasTrans = (flags & 0x01) !== 0
          const transIdx = buf[pos + 3]
          gce = { transparent: hasTrans ? transIdx : -1, disposal }
        }
        pos += blockSize
        if (buf[pos] === 0) pos += 1
        continue
      }
      const sub = readSubBlocks(buf, pos)
      pos = sub.next
      continue
    }
    if (b === 0x2c) {
      if (pos + 9 > buf.length) break
      const fx = buf.readUInt16LE(pos)
      const fy = buf.readUInt16LE(pos + 2)
      const fw = buf.readUInt16LE(pos + 4)
      const fh = buf.readUInt16LE(pos + 6)
      const lctPacked = buf[pos + 8]
      pos += 9

      const hasLct = (lctPacked & 0x80) !== 0
      const interlaced = (lctPacked & 0x40) !== 0
      let ctOffset = gctOffset
      let ctCount = gctCount
      if (hasLct) {
        ctCount = 1 << ((lctPacked & 0x07) + 1)
        ctOffset = pos
        pos += ctCount * 3
      }
      if (pos >= buf.length || ctOffset + ctCount * 3 > buf.length) {
        decodeFailed = true
        break
      }

      const minCodeSize = buf[pos++]
      const sub = readSubBlocks(buf, pos)
      pos = sub.next

      if (!fw || !fh || fx + fw > width || fy + fh > height) {
        decodeFailed = true
        continue
      }

      if (gce.disposal === 3) prevCanvas = Buffer.from(canvas)
      const indices = lzwDecode(minCodeSize, sub.data, fw * fh)
      if (!indices) {
        decodeFailed = true
      } else {
        const interlaceStarts = [0, 4, 2, 1]
        const interlaceSteps = [8, 8, 4, 2]
        let rowIn = 0
        const writeRow = (dstY) => {
          const baseIn = rowIn * fw
          const dstRowStart = (fy + dstY) * width
          for (let x = 0; x < fw; x += 1) {
            const idx = indices[baseIn + x]
            if (idx === gce.transparent || idx < 0 || idx >= ctCount) continue
            const p = (dstRowStart + fx + x) * 3
            const c = ctOffset + idx * 3
            canvas[p] = buf[c]
            canvas[p + 1] = buf[c + 1]
            canvas[p + 2] = buf[c + 2]
          }
          rowIn += 1
        }
        if (interlaced) {
          for (let pass = 0; pass < 4; pass += 1) {
            for (let y = interlaceStarts[pass]; y < fh; y += interlaceSteps[pass]) writeRow(y)
          }
        } else {
          for (let y = 0; y < fh; y += 1) writeRow(y)
        }
        frames.push(Buffer.from(canvas))
      }

      if (gce.disposal === 2) {
        for (let y = 0; y < fh; y += 1) {
          for (let x = 0; x < fw; x += 1) {
            const p = ((fy + y) * width + (fx + x)) * 3
            canvas[p] = 255
            canvas[p + 1] = 255
            canvas[p + 2] = 255
          }
        }
      } else if (gce.disposal === 3 && prevCanvas) {
        prevCanvas.copy(canvas)
        prevCanvas = null
      }
      gce = { transparent: -1, disposal: 0 }
      continue
    }
    break
  }

  let contactSheetPng = null
  if (!decodeFailed && frames.length > 1) {
    const sampleCount = Math.min(Math.max(2, maxFrames), frames.length)
    const targetW = Math.max(16, Math.min(width, Math.floor(Number(maxWidth) || 320)))
    const targetH = Math.max(16, Math.round((height * targetW) / width))
    const gap = 4
    const sheetH = targetH * sampleCount + gap * (sampleCount - 1)
    if (targetW * sheetH <= MAX_GIF_PIXELS) {
      const sheet = Buffer.alloc(targetW * sheetH * 3, 220)
      for (let i = 0; i < sampleCount; i += 1) {
        const fIdx = Math.floor((i * (frames.length - 1)) / (sampleCount - 1))
        const src = frames[fIdx]
        const yOff = i * (targetH + gap)
        for (let dy = 0; dy < targetH; dy += 1) {
          const sy = Math.min(height - 1, Math.floor((dy * height) / targetH))
          for (let dx = 0; dx < targetW; dx += 1) {
            const sx = Math.min(width - 1, Math.floor((dx * width) / targetW))
            const sp = (sy * width + sx) * 3
            const dp = ((yOff + dy) * targetW + dx) * 3
            sheet[dp] = src[sp]
            sheet[dp + 1] = src[sp + 1]
            sheet[dp + 2] = src[sp + 2]
          }
        }
      }
      contactSheetPng = encodeRgbPng(targetW, sheetH, sheet)
    }
  }

  return { width, height, frameCount: frames.length, contactSheetPng }
}

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0)
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crcBuf])
}

export function encodeVerticalSwatchesPng(colors, tileW = 16, tileH = 16) {
  const width = tileW
  const height = tileH * colors.length
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  for (let c = 0; c < colors.length; c += 1) {
    const [r, g, b] = colors[c]
    for (let y = 0; y < tileH; y += 1) {
      const rowOff = (c * tileH + y) * stride
      raw[rowOff] = 0 // filter none
      for (let x = 0; x < width; x += 1) {
        const p = rowOff + 1 + x * 3
        raw[p] = r
        raw[p + 1] = g
        raw[p + 2] = b
      }
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

const FORWARD_HEADER_RE = /^\[.*聊天记录\]\s*$/
const FORWARD_AT_RE = /<@!?([0-9A-Za-z]+)>/g
const FORWARD_ATTACH_RE = /^\[附件(\d+)\]\s*(.*)$/
const FORWARD_URL_RE = /URL[:：]\s*(https?:\/\/\S+)/i

function getRawForwardText(payload) {
  if (typeof payload === 'string') return payload
  if (!payload || typeof payload !== 'object') return ''
  return String(payload.rawContent || payload.raw?.content || payload.content || payload.text || '')
}

export function isForwardedRecord(payload) {
  if (!payload) return false
  if (typeof payload === 'object') {
    if (payload.message_type === 102 || payload.raw?.message_type === 102) return true
    if (Array.isArray(payload.forwarded_messages) && payload.forwarded_messages.length > 0) return true
    if (Array.isArray(payload.records) && payload.records.length > 0) return true
  }
  const raw = getRawForwardText(payload)
  const firstLine = raw.split(/\r?\n/).find((l) => l.trim()) || ''
  if (FORWARD_HEADER_RE.test(firstLine.trim())) return true
  return /<qq_forward|合并转发/i.test(raw)
}

export function extractForwardedImages(raw, max = 4) {
  const text = getRawForwardText(raw)
  const limit = Math.max(0, Number(max) || 0)
  if (!text.trim() || limit === 0) return []

  const out = []
  const seen = new Set()
  for (const line0 of text.split(/\r?\n/)) {
    const line = line0.trim()
    const m = FORWARD_ATTACH_RE.exec(line)
    if (!m) continue
    const rest = m[2]
    if (!/类型[:：]\s*(图片|动图|image)/i.test(rest)) continue
    const u = FORWARD_URL_RE.exec(rest)
    if (!u) continue
    const url = u[1].trim()
    if (seen.has(url)) continue
    try {
      const safe = assertSafeMediaUrl(url)
      seen.add(url)
      out.push(safe)
    } catch {
      /* ignore unsafe forwarded image URL */
    }
    if (out.length >= limit) break
  }
  return out
}

export function parseForwardedRecord(raw) {
  const text = getRawForwardText(raw)
  if (!text.trim()) return { lines: [], count: 0, imageCount: 0 }

  const out = []
  let imageCount = 0
  let cur = { sender: '', content: '', atts: [] }
  const kindLabel = (kind) => {
    if (/动图|gif/i.test(kind)) return '[动图]'
    if (/图片|image/i.test(kind)) return '[图片]'
    if (/视频|video/i.test(kind)) return '[视频]'
    if (/语音|voice|audio/i.test(kind)) return '[语音]'
    return `[${kind}]`
  }
  const flush = () => {
    if (!cur.content && !cur.atts.length) {
      cur = { sender: '', content: '', atts: [] }
      return
    }
    const who = cur.sender || '某人'
    const parts = []
    if (cur.content) parts.push(cur.content)
    for (const a of cur.atts) {
      parts.push(kindLabel(a.kind))
      if (/图片|动图/i.test(a.kind)) imageCount += 1
    }
    out.push(`${who}：${parts.join(' ')}`)
    cur = { sender: '', content: '', atts: [] }
  }

  for (const line0 of text.split(/\r?\n/)) {
    const line = line0.trim()
    if (!line || FORWARD_HEADER_RE.test(line)) continue
    if (/^=+\s*消息\s*\d+\s*=+$/.test(line)) {
      flush()
      continue
    }
    const sender = /^\[发送者\]\s*(.*)$/.exec(line)
    if (sender) { cur.sender = sender[1].trim(); continue }
    const content = /^\[消息内容\]\s*([\s\S]*)$/.exec(line)
    if (content) {
      cur.content = content[1].replace(FACE_RE, '[表情]').replace(FORWARD_AT_RE, '@某人').trim()
      continue
    }
    const att = FORWARD_ATTACH_RE.exec(line)
    if (att) {
      const kind = (/类型[:：]\s*([^\s]+)/.exec(att[2]) || [])[1] || '文件'
      cur.atts.push({ kind })
      continue
    }
    const cleaned = line.replace(FACE_RE, '[表情]').replace(FORWARD_AT_RE, '@某人')
    cur.content = cur.content ? `${cur.content} ${cleaned}` : cleaned
  }
  flush()
  return { lines: out, count: out.length, imageCount }
}

export function formatForwardedRecord(payload, { maxLines = 30, maxImages = 4 } = {}) {
  const items = Array.isArray(payload?.forwarded_messages)
    ? payload.forwarded_messages
    : Array.isArray(payload?.records)
      ? payload.records
      : []

  if (items.length > 0) {
    const lines = []
    const imageUrls = []
    for (const item of items) {
      const sender = String(item?.sender || item?.author?.username || '成员').trim()
      const content = String(item?.content || item?.text || '').replace(FACE_RE, '[表情]').trim()
      lines.push(`- ${sender}：${content || '[非文本消息]'}`)
      for (const att of item?.attachments || []) {
        if (imageUrls.length >= maxImages) break
        try {
          imageUrls.push(assertSafeMediaUrl(att.url))
        } catch {
          /* ignore unsafe forwarded image URL */
        }
      }
    }
    return {
      text: lines.length ? `（系统信息，不用回应：以下是合并转发记录）\n${lines.join('\n')}` : '',
      imageUrls,
    }
  }

  if (!isForwardedRecord(payload)) return { text: '', imageUrls: [] }
  const raw = getRawForwardText(payload)
  const { lines, count, imageCount } = parseForwardedRecord(raw)
  const imageUrls = extractForwardedImages(raw, maxImages)
  if (!count) return { text: '', imageUrls }
  const shown = lines.slice(0, maxLines)
  const head = `[转发的群聊记录，共 ${count} 条${imageCount ? `，其中 ${imageCount} 张图` : ''}]`
  const tail = count > shown.length ? `…（还有 ${count - shown.length} 条没显示）` : ''
  return {
    text: [head, ...shown, tail].filter(Boolean).join('\n'),
    imageUrls,
  }
}
