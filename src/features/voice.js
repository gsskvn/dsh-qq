/**
 * Voice pipeline:
 * - Inbound ASR: prefers QQ's `asr_refer_text`; supports `content_type === 'voice'`
 *   with `voice_wav_url || url`, `{file}` shell template commands, quoted voice
 *   elements, strict timeouts, temp-file cleanup, and failed-ASR placeholder.
 * - Outbound TTS: fail-soft 4-tier fallback chain
 *   `minimax → xiaomi → local → edge` (+ Hub `registerTtsProvider`).
 *   - MiniMax (`https://api.minimaxi.com/v1/t2a_v2`): hex `data.audio`, strips `（…）` style tags.
 *   - Xiaomi (`mimo-v2.5-tts`): base64 audio, keeps `（…）` style tags, default voice `mimo_default`.
 *   - Local IndexTTS2 HTTP: auto-appends `/tts`, 90s timeout, `.mp3` default.
 *   - Built-in Edge-TTS WebSocket client (`Sec-MS-GEC`, handles Buffer/Blob/ArrayBuffer + in-flight settle).
 *   - Over `maxChars` (default 160): returns null so caller sends FULL text (never sliced!).
 */

import { exec, execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expandHome } from '../core/config.js'

export const MINIMAX_TTS_URL = 'https://api.minimaxi.com/v1/t2a_v2'
export const XIAOMI_TTS_URL = 'https://api.xiaomimimo.com/v1/chat/completions'
const EDGE_TRUSTED_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const EDGE_WS_BASE = 'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1'
const EDGE_SEC_MS_GEC_VERSION = '1-143.0.3650.75'
const EDGE_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3'
const MIN_AUDIO_BYTES = 800

export function readKeyFile(filePath) {
  try {
    const p = expandHome(filePath)
    if (!p || !existsSync(p)) return ''
    return readFileSync(p, 'utf8').trim()
  } catch {
    return ''
  }
}

export function stripStyleTags(text) {
  const raw = String(text || '')
  const cleaned = raw.replace(/[（(][^）)]{1,12}[）)]/g, '').replace(/[ \t]{2,}/g, ' ').trim()
  return cleaned || raw.trim()
}

export function looksLikeVoiceRequest(text) {
  return /(?:发|来|说|回|用|听|给我)(?:一?[条段句个])?语音|念(?:一[下遍]|出来|给我听)|说给我听|语音(?:回复|说|念|发)/.test(String(text || ''))
}

export function shouldSendVoice({
  text = '',
  cfg = {},
  chat = {},
  isOwner = false,
  userText = '',
  lastVoiceAt = 0,
  now = Date.now(),
  randomFn = Math.random,
} = {}) {
  const v = cfg?.voice || {}
  if (!v.enabled) return { send: false, reason: 'disabled' }
  const maxChars = Number(v.maxChars) || 160
  if (String(text || '').trim().length === 0) return { send: false, reason: 'empty' }
  if (String(text || '').length > maxChars) return { send: false, reason: 'too-long' }

  const isGroup = chat?.kind === 'group' || chat?.kind === 'channel'
  if (isGroup) {
    if (!v.allowInGroup) return { send: false, reason: 'group-disabled' }
    if (!isOwner || !looksLikeVoiceRequest(userText)) {
      return { send: false, reason: 'group-requires-owner-request' }
    }
    return { send: true, reason: 'owner-request' }
  }

  if (isOwner && looksLikeVoiceRequest(userText)) {
    return { send: true, reason: 'owner-request' }
  }
  const minGapMs = (Number(v.minGapMin) || 0) * 60_000
  if (minGapMs > 0 && lastVoiceAt > 0 && now - lastVoiceAt < minGapMs) {
    return { send: false, reason: 'cooldown' }
  }
  const chance = Number(v.chancePrivate) || 0
  if (chance > 0 && randomFn() < chance) {
    return { send: true, reason: 'chance' }
  }
  return { send: false, reason: 'skipped' }
}

export function extractVoiceTags(text) {
  const out = []
  const re = /<qq[-_]voice\b[^>]*>([\s\S]*?)<\/qq[-_]voice>/gi
  let m
  while ((m = re.exec(String(text || ''))) !== null) {
    const body = String(m[1] || '').trim()
    if (body) out.push(body)
  }
  return out
}

export function extractVoiceTag(text) {
  return extractVoiceTags(text)[0] ?? null
}

async function fetchJsonWithTimeout(fetchImpl, url, init, timeoutMs = 20_000) {
  const controller = new AbortController()
  const h = setTimeout(() => controller.abort(), timeoutMs)
  if (typeof h.unref === 'function') h.unref()
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal })
    if (!res.ok) return null
    return await res.json().catch(() => null)
  } catch {
    return null
  } finally {
    clearTimeout(h)
  }
}

export async function synthesizeMinimax(text, opts = {}, fetchImpl = globalThis.fetch) {
  const keyFile = opts.keyFile || '~/.dsh/secrets/minimax-tts.key'
  const apiKey = String(
    opts.apiKey || readKeyFile(keyFile) || process.env.MINIMAX_API_KEY || process.env.MINIMAX_TTS_API_KEY || '',
  ).trim()
  if (!apiKey) return null
  const cleanText = stripStyleTags(text)
  const body = {
    model: opts.model || 'speech-2.6-hd',
    text: cleanText,
    stream: false,
    voice_setting: {
      voice_id: opts.voiceId || 'Chinese (Mandarin)_ExplorativeGirl',
      speed: Number(opts.speed) || 1,
      vol: Number(opts.vol) || 1,
      pitch: Number(opts.pitch) || 0,
    },
    audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'mp3' },
  }
  const json = await fetchJsonWithTimeout(
    fetchImpl,
    opts.baseUrl || MINIMAX_TTS_URL,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    opts.timeoutMs || 20_000,
  )
  if (typeof json?.base_resp?.status_code === 'number' && json.base_resp.status_code !== 0) return null
  const hex = json?.data?.audio
  if (typeof hex !== 'string' || !hex) return null
  const buf = Buffer.from(hex, 'hex')
  return buf.length >= MIN_AUDIO_BYTES ? { audio: buf, ext: '.mp3', provider: 'minimax' } : null
}

export async function synthesizeXiaomi(text, opts = {}, fetchImpl = globalThis.fetch) {
  const keyFile = opts.keyFile || '~/.dsh/secrets/xiaomi-tts.key'
  const apiKey = String(
    opts.apiKey || readKeyFile(keyFile) || process.env.XIAOMI_TTS_API_KEY || process.env.MIMO_API_KEY || '',
  ).trim()
  if (!apiKey) return null
  const messages = []
  if (opts.style) messages.push({ role: 'user', content: String(opts.style) })
  // Xiaomi natively understands leading `（emotion）` style tags — KEEP original text.
  messages.push({ role: 'assistant', content: String(text || '') })
  const json = await fetchJsonWithTimeout(
    fetchImpl,
    opts.baseUrl || XIAOMI_TTS_URL,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: opts.model || 'mimo-v2.5-tts',
        messages,
        audio: { format: 'mp3', voice: opts.voice || 'mimo_default' },
        stream: false,
      }),
    },
    opts.timeoutMs || 20_000,
  )
  const b64 = json?.choices?.[0]?.message?.audio?.data
  if (typeof b64 !== 'string' || !b64) return null
  const buf = Buffer.from(b64, 'base64')
  return buf.length >= MIN_AUDIO_BYTES ? { audio: buf, ext: '.mp3', provider: 'xiaomi' } : null
}

export async function synthesizeLocalHttp(text, opts = {}, fetchImpl = globalThis.fetch) {
  const rawUrl = String(opts.url || '').trim()
  if (!rawUrl) return null
  const trimmed = rawUrl.replace(/\/+$/, '')
  const url = /\/tts$/i.test(trimmed) ? trimmed : `${trimmed}/tts`
  const controller = new AbortController()
  const h = setTimeout(() => controller.abort(), opts.timeoutMs || 90_000)
  if (typeof h.unref === 'function') h.unref()
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: stripStyleTags(text), voice: opts.voice || undefined }),
      signal: controller.signal,
    })
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.length >= MIN_AUDIO_BYTES ? { audio: buf, ext: opts.ext || '.mp3', provider: 'local' } : null
  } catch {
    return null
  } finally {
    clearTimeout(h)
  }
}

export function generateSecMsGec(nowSeconds) {
  const WIN_EPOCH = 11644473600n
  const now = BigInt(Math.floor(nowSeconds ?? Date.now() / 1000))
  let ticks = (now + WIN_EPOCH) * 10000000n
  const FIVE_MIN = 300n * 10000000n
  ticks -= ticks % FIVE_MIN
  return createHash('sha256')
    .update(ticks.toString() + EDGE_TRUSTED_TOKEN)
    .digest('hex')
    .toUpperCase()
}

export function buildEdgeSsml({ text, voice = 'zh-CN-XiaoyiNeural', rate = '0%', pitch = '0Hz' }) {
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN"><voice name="${voice}"><prosody rate="${rate}" pitch="${pitch}">${esc(text)}</prosody></voice></speak>`
}

function edgeProtocolHeader(path, extra = {}) {
  const lines = Object.entries(extra).map(([k, v]) => `${k}:${v}`)
  lines.push(`Path:${path}`)
  return lines.join('\r\n') + '\r\n\r\n'
}

export async function synthesizeEdge(text, opts = {}) {
  const cleanText = stripStyleTags(text)
  if (!cleanText || cleanText.length > 5000) return null
  const WsCtor = opts.WebSocketClass || globalThis.WebSocket
  const factory = typeof opts.webSocketFactory === 'function'
    ? opts.webSocketFactory
    : (WsCtor ? (url, wsOpts) => new WsCtor(url, wsOpts) : null)
  if (!factory) return null

  const url = `${EDGE_WS_BASE}?TrustedClientToken=${EDGE_TRUSTED_TOKEN}&ConnectionId=${randomUUID().replace(/-/g, '')}&Sec-MS-GEC=${generateSecMsGec()}&Sec-MS-GEC-Version=${EDGE_SEC_MS_GEC_VERSION}`
  const timeoutMs = Number(opts.timeoutMs) || 30_000
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
    Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    MUID: randomBytes(16).toString('hex').toUpperCase(),
  }

  return new Promise((resolve) => {
    let socket
    try {
      socket = factory(url, { headers })
    } catch {
      resolve(null)
      return
    }
    if (!socket) {
      resolve(null)
      return
    }
    const chunks = []
    let done = false
    let inflight = 0
    const waiters = []
    const settleInflight = () => (inflight === 0 ? Promise.resolve() : new Promise((r) => waiters.push(r)))
    const track = (p) => {
      inflight += 1
      Promise.resolve(p).finally(() => {
        inflight -= 1
        if (inflight === 0) waiters.splice(0).forEach((fn) => fn())
      })
    }
    const toBuf = async (data) => {
      if (data == null || typeof data === 'string') return null
      if (Buffer.isBuffer(data)) return data
      if (data instanceof ArrayBuffer) return Buffer.from(data)
      if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      if (typeof data.arrayBuffer === 'function') return Buffer.from(await data.arrayBuffer())
      return null
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const finish = (buf) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { socket.close?.() } catch { /* ignore */ }
      resolve(buf && buf.length >= MIN_AUDIO_BYTES ? { audio: buf, ext: '.mp3', provider: 'edge' } : null)
    }

    const onOpen = () => {
      try {
        const cfgFrame = edgeProtocolHeader('speech.config', { 'Content-Type': 'application/json; charset=utf-8' })
          + JSON.stringify({
            context: {
              synthesis: {
                audio: {
                  metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
                  outputFormat: EDGE_OUTPUT_FORMAT,
                },
              },
            },
          })
        const ssml = buildEdgeSsml({
          text: cleanText,
          voice: opts.voice || 'zh-CN-XiaoyiNeural',
          rate: opts.rate || '0%',
          pitch: opts.pitch || '0Hz',
        })
        const ssmlFrame = edgeProtocolHeader('ssml', {
          'X-RequestId': randomUUID().replace(/-/g, ''),
          'Content-Type': 'application/ssml+xml',
        }) + ssml
        socket.send(cfgFrame)
        socket.send(ssmlFrame)
      } catch {
        finish(null)
      }
    }

    const onMessage = (ev) => {
      const data = ev && typeof ev === 'object' && 'data' in ev ? ev.data : ev
      if (typeof data === 'string') {
        if (data.includes('Path:turn.end')) {
          void settleInflight().then(() => finish(chunks.length ? Buffer.concat(chunks) : null))
        }
        return
      }
      track((async () => {
        const buf = await toBuf(data)
        if (!buf || buf.length < 2) return
        const hdrLen = buf.readUInt16BE(0)
        if (buf.length <= 2 + hdrLen) return
        const header = buf.subarray(2, 2 + hdrLen).toString('utf8')
        if (header.includes('Path:audio')) {
          chunks.push(buf.subarray(2 + hdrLen))
        }
      })())
    }

    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('open', onOpen)
      socket.addEventListener('message', onMessage)
      socket.addEventListener('error', () => finish(null))
      socket.addEventListener('close', () => {
        void settleInflight().then(() => finish(chunks.length ? Buffer.concat(chunks) : null))
      })
    } else {
      socket.onopen = onOpen
      socket.onmessage = onMessage
      socket.onerror = () => finish(null)
      socket.onclose = () => {
        void settleInflight().then(() => finish(chunks.length ? Buffer.concat(chunks) : null))
      }
    }
  })
}

export async function synthesizeWithFallback(text, {
  cfg = {},
  hub = null,
  fetchImpl = globalThis.fetch,
  WebSocketClass = undefined,
  logger = null,
} = {}) {
  const raw = String(text || '').trim()
  const maxChars = Number(cfg?.voice?.maxChars) || 160
  if (!raw || raw.length > maxChars) return null

  const chain = Array.isArray(cfg?.voice?.chain) && cfg.voice.chain.length
    ? cfg.voice.chain
    : ['minimax', 'xiaomi', 'local', 'edge']
  const providersCfg = cfg?.voice?.providers || {}

  for (const name of chain) {
    try {
      const custom = hub?.getTtsProvider?.(name)
      if (custom) {
        const res = await custom.synthesize(raw, { cfg, options: providersCfg[name] || {} })
        if (res?.audio && res.audio.length >= MIN_AUDIO_BYTES) {
          return { ...res, provider: name }
        }
        continue
      }
      if (name === 'minimax') {
        const r = await synthesizeMinimax(raw, providersCfg.minimax || {}, fetchImpl)
        if (r) return r
      } else if (name === 'xiaomi') {
        const r = await synthesizeXiaomi(raw, providersCfg.xiaomi || {}, fetchImpl)
        if (r) return r
      } else if (name === 'local') {
        const r = await synthesizeLocalHttp(raw, providersCfg.local || {}, fetchImpl)
        if (r) return r
      } else if (name === 'edge') {
        const r = await synthesizeEdge(raw, { ...(providersCfg.edge || {}), WebSocketClass })
        if (r) return r
      }
    } catch (err) {
      logger?.warn?.(`TTS provider "${name}" failed (falling back): ${err?.message || err}`)
    }
  }
  return null
}

function isVoiceAttachment(a) {
  if (!a || typeof a !== 'object') return false
  const ct = String(a.content_type || '').toLowerCase()
  return ct === 'voice' || ct.startsWith('audio/') || Boolean(a.asr_refer_text) || Boolean(a.voice_wav_url)
}

export function extractQuotedVoiceAttachments(raw, maxVoice = 3) {
  if (!raw || typeof raw !== 'object' || maxVoice <= 0) return []
  const out = []
  const walk = (list, depth = 0) => {
    if (!Array.isArray(list) || depth > 2 || out.length >= maxVoice) return
    for (const el of list) {
      if (!el || typeof el !== 'object') continue
      for (const att of Array.isArray(el.attachments) ? el.attachments : []) {
        if (out.length >= maxVoice) break
        if (isVoiceAttachment(att)) out.push(att)
      }
      for (const k of ['reply_msg', 'ref_msg', 'message_reference']) {
        if (el[k] && typeof el[k] === 'object') walk([el[k]], depth + 1)
      }
      if (Array.isArray(el.msg_elements)) walk(el.msg_elements, depth + 1)
    }
  }
  walk(raw.msg_elements)
  return out
}

/**
 * Resolve inbound voice text from QQ attachments.
 * Prefers `asr_refer_text` (zero extra network/process cost); falls back to
 * downloading `voice_wav_url || url` and running `command`.
 */
export async function transcribeVoiceAttachments(attachments = [], {
  command = '',
  timeoutMs = 60_000,
  fetchImpl = globalThis.fetch,
  maxVoice = 3,
  logger = null,
} = {}) {
  const list = (Array.isArray(attachments) ? attachments : [])
    .filter(isVoiceAttachment)
    .slice(0, maxVoice)
  const out = []

  for (const att of list) {
    if (att.asr_refer_text && String(att.asr_refer_text).trim()) {
      out.push(String(att.asr_refer_text).trim())
      continue
    }
    const audioUrl = String(att.voice_wav_url || att.url || '').trim()
    if (!command || !audioUrl) {
      out.push('（收到一条语音，没能转成文字）')
      continue
    }
    let dir = null
    try {
      dir = mkdtempSync(join(tmpdir(), 'dsh-qq-asr-'))
      const ext = att.voice_wav_url ? '.wav' : '.audio'
      const audioFile = join(dir, `in${ext}`)
      const controller = new AbortController()
      const h = setTimeout(() => controller.abort(), Math.min(timeoutMs, 20_000))
      if (typeof h.unref === 'function') h.unref()
      try {
        const res = await fetchImpl(audioUrl, { signal: controller.signal })
        if (!res.ok) {
          out.push('（收到一条语音，没能转成文字）')
          continue
        }
        writeFileSync(audioFile, Buffer.from(await res.arrayBuffer()))
      } finally {
        clearTimeout(h)
      }
      const stdout = await new Promise((resolve) => {
        if (command.includes('{file}')) {
          const cmd = command.replaceAll('{file}', `"${audioFile}"`)
          exec(cmd, { timeout: timeoutMs, windowsHide: true }, (err, outText) => {
            resolve(err ? '' : String(outText || '').trim())
          })
        } else {
          execFile(command, [audioFile], { timeout: timeoutMs, windowsHide: true }, (err, outText) => {
            resolve(err ? '' : String(outText || '').trim())
          })
        }
      })
      out.push(stdout || '（收到一条语音，没能转成文字）')
    } catch (err) {
      logger?.warn?.(`ASR failed: ${err?.message || err}`)
      out.push('（收到一条语音，没能转成文字）')
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }
  return out
}
