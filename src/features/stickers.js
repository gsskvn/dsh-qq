/**
 * Sticker library (`stickers/index.json`) and generic Meme library.
 *
 * Security invariants:
 * - Single pure `evaluateStickerPermission` gate for keep/forget operations.
 * - Magic-byte format detection (`.png/.jpg/.gif/.webp`) & 8MB/60-item caps.
 * - `pickStickIndex` indexes against ORIGINAL images (`originals.length`),
 *   never intermediate GIF contact-sheet blocks.
 * - Safe filenames prevent path traversal.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, extname } from 'node:path'
import { detectImageFormat } from './media.js'

export const STICKER_DIR = 'stickers'
export const INDEX_FILE = 'index.json'
export const MAX_STICKERS = 60
export const MAX_STICKER_BYTES = 8 * 1024 * 1024
export const MEME_CATEGORIES = ['happy', 'angry', 'sad', 'shy', 'confused', 'daily']

export const STICKER_MOOD_RULES = [
  [/angry|mad|气鼓鼓|叉腰|生气|发火|恼|怒|瞪|不爽|摇头不行|哼/, 'angry'],
  [/happy|smile|thumb|ok|开心|高兴|笑|得意|赞|大拇指|棒|庆祝|被夸/, 'happy'],
  [/sad|cry|weep|dizzy|难过|哭|委屈|伤心|泪|晕|求饶/, 'sad'],
  [/shy|blush|hide|害羞|脸红|捂脸|腼腆|躲起来|偷看/, 'shy'],
  [/confused|think|question|疑惑|困惑|问号|不懂|思考|托腮|懵/, 'confused'],
  [/like|love|heart|比心|爱心|喜欢/, 'like'],
  [/sleep|nap|枕头|睡觉|晚安|困/, 'sleep'],
  [/morning|greet|wave|早上好|早安|挥手|打招呼/, 'morning'],
  [/work|tired|busy|摸鱼|加班|崩溃|打工|干活/, 'work'],
  [/surprised|shock|吓|惊|跳起|大叫/, 'surprised'],
  [/sigh|无语|叹气|无奈/, 'sigh'],
  [/daily|eat|躺平|干饭|日常|发呆/, 'daily'],
]

export function moodForStickerName(name) {
  const raw = String(name || '').trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  for (const [re, mood] of STICKER_MOOD_RULES) {
    if (re.test(lower)) return mood
  }
  return null
}

const CN_MOOD_HINTS = [
  [/生气|发火|恼|怒|瞪|气鼓鼓|叉腰|不爽|哼/, 'angry'],
  [/开心|高兴|笑|得意|庆祝|棒|赞|乐/, 'happy'],
  [/难过|哭|委屈|伤心|泪|晕|求饶/, 'sad'],
  [/害羞|脸红|捂脸|腼腆|偷看|躲/, 'shy'],
  [/疑惑|困惑|问号|不懂|思考|托腮|懵/, 'confused'],
  [/躺平|摸鱼|干饭|睡|无语|日常|发呆/, 'daily'],
]

function inferMoodFromKeyword(kw) {
  const s = String(kw || '').trim()
  for (const [re, mood] of CN_MOOD_HINTS) {
    if (re.test(s)) return mood
  }
  return ''
}

export const KEEP_TAG_RE = /<qq[-_]keep(?:\s+(\d+))?\s*[^>]*>([\s\S]*?)<\/qq[-_]keep>/gi
export const FORGET_TAG_RE = /<qq[-_]forget(?:\s+([^>]*?))?\s*>([\s\S]*?)<\/qq[-_]forget>/gi
export const STICKER_TAG_RE = /<qq[-_]sticker\b[^>]*>([\s\S]*?)<\/qq[-_]sticker>/gi
export const MEME_TAG_RE = /<qq[-_]meme\b([^>]*)>([\s\S]*?)<\/qq[-_]meme>/gi
export const BRACKET_MEME_RE = /\[表情[:：]\s*([^\]]{1,80})\]/g

export function safeStickerName(raw) {
  const s = String(raw || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '')
    .replace(/\.+/g, '')
    .trim()
    .slice(0, 32)
  return s || ''
}

export function parseKeepTags(text) {
  const out = []
  const re = new RegExp(KEEP_TAG_RE.source, 'gi')
  let m
  while ((m = re.exec(String(text || ''))) !== null) {
    const name = safeStickerName(m[2])
    if (!name) continue
    out.push({ which: m[1] ? Number(m[1]) : null, name })
  }
  return out
}

export function parseForgetTags(text) {
  const s = String(text || '')
  const out = []
  const re = new RegExp(FORGET_TAG_RE.source, 'gi')
  let m
  while ((m = re.exec(s)) !== null) {
    const attrName = safeStickerName(m[1])
    const body = String(m[2] || '').trim()
    if (attrName) {
      out.push({ name: attrName, reason: body })
      continue
    }
    // Compatibility: `<qq-forget>名字</qq-forget>理由` or bare `<qq-forget>名字</qq-forget>`.
    const innerName = safeStickerName(body)
    if (!innerName) continue
    const after = s.slice(m.index + m[0].length).split(/\r?\n/, 1)[0].trim()
    out.push({ name: innerName, reason: after })
  }
  return out
}

export function parseStickerTags(text) {
  const out = []
  const re = new RegExp(STICKER_TAG_RE.source, 'gi')
  let m
  while ((m = re.exec(String(text || ''))) !== null) {
    const name = safeStickerName(m[1])
    if (name) out.push(name)
  }
  return out
}

export function parseMemeTags(text, { max = 2 } = {}) {
  const s = String(text || '')
  const out = []
  const re = new RegExp(MEME_TAG_RE.source, 'gi')
  let m
  while ((m = re.exec(s)) !== null && out.length < max) {
    const attrs = String(m[1] || '')
    const inner = String(m[2] || '').trim()
    let mood = (/mood\s*=\s*["']([^"']+)["']/i.exec(attrs) || [])[1] || ''
    let keyword = (/keyword\s*=\s*["']([^"']+)["']/i.exec(attrs) || [])[1] || ''
    const paramMood = /<parameter\s+name=["']mood["'][^>]*>([\s\S]*?)<\/parameter>/i.exec(inner)
    const paramKw = /<parameter\s+name=["']keyword["'][^>]*>([\s\S]*?)<\/parameter>/i.exec(inner)
    if (paramMood) mood = paramMood[1].trim()
    if (paramKw) keyword = paramKw[1].trim()
    if (!mood && !keyword && inner && !inner.includes('<parameter')) {
      const lower = inner.toLowerCase()
      if (MEME_CATEGORIES.includes(lower)) mood = lower
      else {
        keyword = inner
        mood = inferMoodFromKeyword(inner)
      }
    }
    if (!mood && keyword) mood = inferMoodFromKeyword(keyword)
    if (mood || keyword) out.push({ mood: mood.toLowerCase(), keyword })
  }
  // Web-style `[表情: 描述]` notation
  const br = new RegExp(BRACKET_MEME_RE.source, 'g')
  while ((m = br.exec(s)) !== null && out.length < max) {
    const kw = String(m[1] || '').trim()
    if (!kw) continue
    out.push({ mood: inferMoodFromKeyword(kw), keyword: kw })
  }
  return out
}

export function evaluateStickerPermission({
  action = 'keep',
  keepScope = 'owner-images',
  isOwner = false,
  testMode = false,
  requireTestMode = false,
  chatKind = 'user',
  imageFromOwner = false,
} = {}) {
  // Actor gate ALWAYS requires owner for BOTH keep and forget (even when keepScope === 'anyone').
  if (!isOwner) return { allowed: false, reason: 'owner-only' }
  if (action === 'forget') {
    if (requireTestMode && !testMode) return { allowed: false, reason: 'test-mode-required' }
    return { allowed: true }
  }
  if (keepScope === 'anyone') return { allowed: true }
  if (keepScope === 'owner-only') {
    if (chatKind !== 'user' && requireTestMode && !testMode) {
      return { allowed: false, reason: 'test-mode-required' }
    }
    return { allowed: true }
  }
  // Default `owner-images`: allowed in private chat with owner, or in group when owner sent the image (or testMode).
  if (chatKind === 'user') return { allowed: true }
  if (imageFromOwner) return { allowed: true }
  if (!requireTestMode || testMode) return { allowed: true }
  return { allowed: false, reason: 'test-mode-required' }
}

/**
 * Pick which ORIGINAL image to save. Always uses `nOrigs` (NOT `nImgs` which
 * may include generated GIF contact sheets!).
 */
export function pickStickIndex(keep, nImgs, nOrigs) {
  const total = Math.max(0, Number(nOrigs) || 0)
  if (total === 0) return { ok: false, reason: 'no-original-image' }
  if (keep?.which !== null && keep?.which !== undefined) {
    const idx = Number(keep.which) - 1
    if (!Number.isInteger(idx) || idx < 0 || idx >= total) {
      return { ok: false, reason: `invalid-index:${keep.which}/${total}` }
    }
    return { ok: true, index: idx }
  }
  if (total === 1) return { ok: true, index: 0 }
  return { ok: false, reason: 'ambiguous-multiple-images' }
}

function indexPath(wsPath) {
  return join(wsPath, STICKER_DIR, INDEX_FILE)
}

export function loadStickers(wsPath) {
  const dir = join(wsPath, STICKER_DIR)
  const file = indexPath(wsPath)
  const items = {}
  let hadLegacyWrapper = false

  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (Array.isArray(parsed.items)) {
          hadLegacyWrapper = true
          for (const rec of parsed.items) {
            if (!rec || typeof rec !== 'object' || !rec.name || !rec.file) continue
            const name = String(rec.name)
            const addedAt = Number.isFinite(Number(rec.addedAt))
              ? Number(rec.addedAt)
              : (rec.at ? Date.parse(rec.at) || Date.now() : Date.now())
            items[name] = {
              ...rec,
              name,
              file: String(rec.file),
              addedAt,
            }
          }
        } else {
          for (const [k, rec] of Object.entries(parsed)) {
            if (!rec || typeof rec !== 'object' || !rec.file) continue
            const name = String(rec.name || k)
            const addedAt = Number.isFinite(Number(rec.addedAt))
              ? Number(rec.addedAt)
              : (rec.at ? Date.parse(rec.at) || Date.now() : Date.now())
            items[name] = {
              ...rec,
              name,
              file: String(rec.file),
              addedAt,
            }
          }
        }
      }
    } catch {
      return {}
    }
  }

  // Self-heal entries whose backing file vanished (do not touch clean canonical files unnecessarily).
  let dirty = false
  for (const [k, rec] of Object.entries(items)) {
    if (!rec?.file || !existsSync(join(dir, rec.file))) {
      delete items[k]
      dirty = true
    }
  }
  if (dirty) saveStickers(wsPath, items)
  // Keep reference to satisfy lint/readability if inspected later.
  void hadLegacyWrapper
  return items
}

export function saveStickers(wsPath, items) {
  const dir = join(wsPath, STICKER_DIR)
  mkdirSync(dir, { recursive: true })
  const file = indexPath(wsPath)
  const arr = Object.entries(items || {}).map(([key, rec]) => {
    const name = String(rec?.name || key)
    const addedAt = Number.isFinite(Number(rec?.addedAt))
      ? Number(rec.addedAt)
      : (rec?.at ? Date.parse(rec.at) || Date.now() : Date.now())
    const out = {
      ...rec,
      name,
      file: String(rec?.file || ''),
      at: rec?.at || new Date(addedAt).toISOString(),
      addedAt,
    }
    return out
  })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify({ items: arr }, null, 2), 'utf8')
  renameSync(tmp, file)
}

export function keepSticker(wsPath, name, buffer, { maxItems = MAX_STICKERS } = {}) {
  const safe = safeStickerName(name)
  if (!safe) return { ok: false, reason: 'invalid-name' }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, reason: 'empty-buffer' }
  if (buffer.length > MAX_STICKER_BYTES) return { ok: false, reason: 'too-large' }
  const fmt = detectImageFormat(buffer)
  if (!fmt) return { ok: false, reason: 'unsupported-format' }

  const dir = join(wsPath, STICKER_DIR)
  mkdirSync(dir, { recursive: true })
  const items = loadStickers(wsPath)
  const fileName = `${safe}${fmt.ext}`
  const target = join(dir, fileName)
  const tmp = `${target}.tmp-${process.pid}`
  writeFileSync(tmp, buffer)
  renameSync(tmp, target)

  items[safe] = {
    name: safe,
    file: fileName,
    at: new Date().toISOString(),
    addedAt: Date.now(),
    bytes: buffer.length,
  }
  const keys = Object.keys(items)
  if (keys.length > maxItems) {
    keys.sort((a, b) => (items[a].addedAt || 0) - (items[b].addedAt || 0))
    while (keys.length > maxItems) {
      const oldest = keys.shift()
      const rec = items[oldest]
      delete items[oldest]
      if (rec?.file) rmSync(join(dir, rec.file), { force: true })
    }
  }
  saveStickers(wsPath, items)
  return { ok: true, name: safe, file: target }
}

export function forgetSticker(wsPath, name) {
  const safe = safeStickerName(name)
  if (!safe) return { ok: false, reason: 'invalid-name' }
  const dir = join(wsPath, STICKER_DIR)
  const items = loadStickers(wsPath)
  const rec = items[safe]
  if (!rec) return { ok: false, reason: 'not-found' }
  delete items[safe]
  if (rec.file) rmSync(join(dir, rec.file), { force: true })
  saveStickers(wsPath, items)
  return { ok: true, name: safe }
}

export function getStickerPath(wsPath, name) {
  const safe = safeStickerName(name)
  if (!safe) return null
  const items = loadStickers(wsPath)
  const rec = items[safe]
  if (!rec?.file) return null
  const full = join(wsPath, STICKER_DIR, rec.file)
  return existsSync(full) ? full : null
}

export function listStickers(wsPath) {
  const items = loadStickers(wsPath)
  return Object.entries(items)
    .map(([name, rec]) => ({ name, ...rec }))
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
}

export function formatStickerListNotice(wsPath, { mode = 'companion' } = {}) {
  const list = listStickers(wsPath)
  const isWork = mode === 'assistant' || mode === 'mirror'
  if (!list.length) {
    return isWork
      ? '（系统信息，不用回应：当前贴纸图库为空，如需收藏可用 <qq-keep>名称</qq-keep>。）'
      : '（系统信息，不用回应：当前图库还是空的，看到有意思的图可以用 <qq-keep>名字</qq-keep> 收藏）'
  }
  return isWork
    ? `（系统信息，不用回应：当前图库共有 ${list.length} 张贴纸，可用 <qq-sticker>名称</qq-sticker> 发送：${list.map((s) => s.name).join('、')}。）`
    : `（系统信息，不用回应：当前图库有 ${list.length} 张贴纸可发，可用 <qq-sticker>名字</qq-sticker> 发送：${list.map((s) => s.name).join('、')}）`
}

export class MemeLibrary {
  constructor(libraryDir = '') {
    const explicit = String(libraryDir || '').trim()
    if (explicit) {
      this.dir = explicit
    } else {
      const fallback = join(homedir(), '.dsh', 'meme-packs')
      this.dir = existsSync(fallback) ? fallback : ''
    }
  }

  _listFolder(folder, mood = '', pack = '') {
    if (!existsSync(folder)) return []
    try {
      return readdirSync(folder)
        .filter((f) => {
          const ext = extname(f).toLowerCase()
          return ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif' || ext === '.webp'
        })
        .map((f) => ({ name: f, path: join(folder, f), full: join(folder, f), mood, pack }))
    } catch {
      return []
    }
  }

  /**
   * Scan both layouts:
   *  1. Flat categories: `<dir>/<mood>/*.(png|jpg|jpeg|gif|webp)`
   *  2. DSH meme-packs:  `<dir>/<pack>/memes/<mood>/*.(png|jpg|jpeg|gif|webp)`
   * Hidden folders (e.g. `.send-cache`) are skipped.
   */
  scanAll() {
    if (!this.dir || !existsSync(this.dir)) return []
    const out = []
    let entries = []
    try {
      entries = readdirSync(this.dir, { withFileTypes: true })
    } catch {
      return out
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const sub = join(this.dir, ent.name)
      const nestedMemes = join(sub, 'memes')
      if (existsSync(nestedMemes)) {
        // Multi-pack layout: `<pack>/memes/<mood>/*`
        let moodDirs = []
        try {
          moodDirs = readdirSync(nestedMemes, { withFileTypes: true })
        } catch {
          continue
        }
        for (const md of moodDirs) {
          if (!md.isDirectory() || md.name.startsWith('.')) continue
          out.push(...this._listFolder(join(nestedMemes, md.name), md.name.toLowerCase(), ent.name))
        }
      } else {
        // Flat layout: `<mood>/*`
        out.push(...this._listFolder(sub, ent.name.toLowerCase(), ''))
      }
    }
    return out
  }

  count() {
    return this.scanAll().length
  }

  pick(category = '', randomFn = Math.random, keyword = '') {
    const all = this.scanAll()
    if (!all.length) return null
    const cat = String(category || '').trim().toLowerCase()
    const kw = String(keyword || '').trim().toLowerCase()

    let pool = all
    if (cat && MEME_CATEGORIES.includes(cat)) {
      const byMood = all.filter((item) => item.mood === cat)
      if (byMood.length > 0) pool = byMood
    }
    if (kw) {
      const byKw = pool.filter(
        (item) => item.name.toLowerCase().includes(kw) || item.path.toLowerCase().includes(kw),
      )
      if (byKw.length > 0) pool = byKw
    }
    const idx = Math.floor(randomFn() * pool.length) % pool.length
    return pool[idx].path
  }
}
