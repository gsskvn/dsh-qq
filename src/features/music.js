/**
 * Optional NetEase Cloud Music link extractor & metadata fetcher (detail + LRC
 * lyrics + official Chinese translation + top 5 hot comments).
 * Supports regular links (`music.163.com/.../song?id=`, `/m/song`, `/song/id`)
 * and mobile share short links (`https://163cn.tv/xxxx`).
 * Strict timeout, maxChars limit, and fail-soft design.
 */

const DEFAULT_MAX_CHARS = 1200
const FETCH_TIMEOUT_MS = 8_000

export function extractSongIds(text) {
  const s = String(text ?? '')
  const ids = []
  for (const m of s.matchAll(/music\.163\.com\/(?:#\/|m\/)?song(?:\/|\?(?:[^#\s]*&)?id=)(\d{4,})/gi)) {
    ids.push(m[1])
  }
  for (const m of s.matchAll(/https?:\/\/163cn\.tv\/([A-Za-z0-9]+)/gi)) {
    ids.push(`short:${m[1]}`)
  }
  return [...new Set(ids)]
}

export function extractNeteaseSongId(text) {
  const first = extractSongIds(text)[0]
  if (!first) return null
  return first.startsWith('short:') ? first : first
}

export function stripLrc(lyric) {
  return String(lyric ?? '')
    .split('\n')
    .map((l) => l.replace(/\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/g, '').trim())
    .filter(Boolean)
    .join('\n')
}

async function resolveShort(code, doFetch) {
  try {
    const r = await doFetch(`https://163cn.tv/${code}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    const u = r?.url || ''
    const m = /song(?:\/|\?(?:[^#\s]*&)?id=)(\d{4,})/i.exec(u)
    return m ? m[1] : ''
  } catch {
    return ''
  }
}

export async function fetchSongInfo(id, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  try {
    let sid = String(id || '')
    if (sid.startsWith('short:')) {
      sid = await resolveShort(sid.slice(6), fetchImpl)
      if (!sid) return null
    }
    if (!/^\d{3,15}$/.test(sid)) return null

    const headers = {
      'user-agent': 'Mozilla/5.0',
      referer: 'https://music.163.com/',
    }
    const opts = { headers, signal: AbortSignal.timeout(timeoutMs) }
    const [detailR, lyricR, cmtR] = await Promise.all([
      fetchImpl(`https://music.163.com/api/song/detail?ids=%5B${sid}%5D`, opts),
      fetchImpl(`https://music.163.com/api/song/lyric?id=${sid}&lv=1&kv=1&tv=-1`, opts).catch(() => null),
      fetchImpl(`https://music.163.com/api/v1/resource/comments/R_SO_4_${sid}?limit=5&offset=0`, opts).catch(() => null),
    ])
    if (!detailR?.ok) return null
    const detail = await detailR.json().catch(() => null)
    const song = detail?.songs?.[0]
    if (!song?.name) return null

    let lyric = ''
    let tlyric = ''
    let comments = []
    try {
      const lj = lyricR?.ok ? await lyricR.json() : null
      lyric = stripLrc(lj?.lrc?.lyric || '')
      tlyric = stripLrc(lj?.tlyric?.lyric || '')
    } catch {
      /* lyric failure does not block song info */
    }
    try {
      const cj = cmtR?.ok ? await cmtR.json() : null
      const list = cj?.hotComments?.length ? cj.hotComments : (cj?.comments || [])
      comments = list.slice(0, 5).map((c) => String(c?.content || '').replace(/\s+/g, ' ').slice(0, 40)).filter(Boolean)
    } catch {
      /* comment failure does not block song info */
    }

    return {
      name: String(song.name || ''),
      artists: (song.artists || []).map((a) => a?.name).filter(Boolean).join('/'),
      album: String(song.album?.name || ''),
      lyric,
      tlyric,
      comments,
    }
  } catch {
    return null
  }
}

export function buildMusicNotice(info, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  if (!info || !info.name) return ''
  const head =
    '（系统信息，不用回应：对方分享了一首歌。你手上只有下面这些文字，没有声音 —— '
    + '别描述旋律、前奏或鼓点，要说就说歌词和评论里真有的东西。）'
  const parts = [
    `歌：《${info.name}》${info.artists ? ' · ' + info.artists : ''}${info.album ? ' · 专辑《' + info.album + '》' : ''}`,
  ]
  if (info.lyric) {
    const lines = info.lyric.split('\n')
    let pick
    if (lines.length <= 40) {
      pick = lines.slice(0, 20)
    } else {
      const midStart = Math.max(12, Math.floor(lines.length / 2))
      pick = [...lines.slice(0, 12), '……', ...lines.slice(midStart, midStart + 4)]
    }
    parts.push('歌词（节选）：\n' + pick.join('\n'))
    if (info.tlyric) {
      parts.push('（中文翻译）\n' + info.tlyric.split('\n').slice(0, 10).join('\n'))
    }
  }
  if (info.comments?.length) {
    parts.push('热评：' + info.comments.join(' ｜ '))
  }
  const text = `${head}\n${parts.join('\n')}`
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

export async function fetchNeteaseSongInfo(songId, {
  fetchImpl = globalThis.fetch,
  timeoutMs = FETCH_TIMEOUT_MS,
  maxChars = DEFAULT_MAX_CHARS,
} = {}) {
  const info = await fetchSongInfo(songId, { fetchImpl, timeoutMs })
  if (!info) return null
  return buildMusicNotice(info, { maxChars })
}

export async function maybeBuildMusicNotice(text, cfg = {}, fetchImpl = globalThis.fetch) {
  if (!cfg?.features?.music?.enabled) return ''
  const ids = extractSongIds(text).slice(0, 1)
  if (!ids.length) return ''
  const info = await fetchSongInfo(ids[0], { fetchImpl })
  return buildMusicNotice(info, { maxChars: cfg.features.music.maxChars || DEFAULT_MAX_CHARS })
}
