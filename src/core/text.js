/**
 * Pure outbound safety cleaning, formatting, paragraph splitting, and UTF-8
 * passive-budget chunking utilities.
 *
 * Security boundary: ALL outbound paths MUST pass through `cleanOutboundText`.
 */

const KNOWN_QQ_TAG_NAMES = [
  'qq-memory',
  'qq-shared',
  'qq-private-memory',
  'qq-keep',
  'qq-forget',
  'qq-sticker',
  'qq-meme',
  'qq-voice',
  'qq-quote',
  'qq_meme',
  'qq_memory',
  'qq_shared',
  'qq_private_memory',
]

const SELF_TALK_LINE_RE = new RegExp([
  String.raw`(?:no|nope|actually|wait|hold on|hmm)\s*,\s*(?:don'?t|do not|let me|I should)`,
  String.raw`don'?t say that`,
  String.raw`Just the one line`,
  String.raw`^(?:Let me|I'?ll just|I should|I need to|Options?|draft|reasoning|thinking)\s*[:：]?`,
  String.raw`^(?:Let me plan|My reply|Reply|Response|Answer)\s*[:：]`,
  String.raw`我按[^。\n]{0,12}写`,
  String.raw`图库没收到`,
  String.raw`^[（(][^）)]{0,60}(?:那边的事|按存的|内部|技术|系统)[^）)]{0,40}[）)]\s*$`,
  String.raw`标签(?:名|要写|要用|用|改|换|不准|不在|写错)`,
  String.raw`不在图库|图库(?:里|中)(?:没有|没)`,
  String.raw`^用一个`,
  String.raw`^就用这个[。.！!]`,
  String.raw`用过[。.？?][^\n]{0,40}用过`,
  String.raw`^选[「"“]`,
  String.raw`^(?:其实)?(?:发文字就够|文字就够|我就发一句|不加了|还是加一个吧)`,
].join('|'), 'i')
const FINAL_MARKER_RE = /(?:^|\n)[^\n]*?\b(?:Final|FINAL)\s*[:：]\s*|(?:^|\n)[^\n]*?(?:最终回复|最终|回复)\s*[:：]\s*/g
const INTERNAL_VERSION_RE = /(?<![A-Za-z0-9])r\d+c\d+(?![A-Za-z0-9])/gi
const MEME_BRACKET_RE = /\[表情[:：]\s*[^\]]{1,80}\]/g
const NOTICE_PAREN_RE = /（(?:系统信息|你的身份)[，,][^）]*）/g
const UNCLOSED_NOTICE_RE = /（(?:系统信息|你的身份)[，,][^）]*$/g
const STANDALONE_HINT_RE = /^[（(](?:图库不用动|不用回应|不用念出来)[）)]\s*$/gm

export function textFromBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

export function looksLikeSelfTalk(text) {
  const s = String(text || '')
  return /—\s*no,\s*don't say that/i.test(s)
    || /\bJust the one line\.\s*Final:/i.test(s)
    || /(?:^|\n)\s*Final\s*[:：]/i.test(s)
    || /^<think[\s>]/im.test(s)
}

export function stripSelfTalk(text) {
  const raw = String(text || '')
  const hadOnlyThink = /^\s*<think\b[\s\S]*?(?:<\/think>|$)\s*$/i.test(raw)
  let out = raw
  // Strip <think>...</think> and unclosed <think> to end-of-text.
  out = out.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
  out = out.replace(/<think\b[^>]*>[\s\S]*$/gi, '')
  if (!out.trim() && hadOnlyThink) return ''

  // Take text after the LAST explicit Final:/最终:/最终回复: marker (never delete real reply!).
  const markerRe = new RegExp(FINAL_MARKER_RE.source, 'g')
  let lastEnd = -1
  let m
  while ((m = markerRe.exec(out)) !== null) {
    lastEnd = m.index + m[0].length
  }
  if (lastEnd > 0) {
    const tail = out.slice(lastEnd).trim()
    if (tail && tail.length <= 500) out = tail
  }

  // Drop standalone rehearsal / sticker-selection meta lines.
  const withoutMeta = out
    .split('\n')
    .filter((line) => !SELF_TALK_LINE_RE.test(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  // Empty fallback: never silently swallow a genuine reply.
  return withoutMeta || out.trim() || (hadOnlyThink ? '' : raw.trim())
}

export function findUnknownQqTags(text) {
  const s = String(text || '')
  const found = new Set()
  const re = /<\/?(qq[-_][a-z0-9_-]+)\b[^>]*>/gi
  let m
  while ((m = re.exec(s)) !== null) {
    const tag = m[1].toLowerCase()
    if (!KNOWN_QQ_TAG_NAMES.includes(tag)) found.add(tag)
  }
  return [...found]
}

export function stripInternalTags(text) {
  let out = String(text || '')
  // 1. Paired known internal tags + DSH system reminder tags.
  out = out.replace(/<(qq[-_](?:memory|shared|private[-_]memory|keep|forget|sticker|meme|voice|quote))\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  out = out.replace(/<(system-reminder|goal-round-reminder|tool-reminder|repeat-tool-reminder)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  // 2. Unclosed sensitive block tags MUST be stripped all the way to EOF so body never leaks.
  out = out.replace(/<(qq[-_](?:memory|shared|private[-_]memory|voice)|system-reminder|goal-round-reminder|tool-reminder|repeat-tool-reminder)\b[^>]*>[\s\S]*$/gi, '')
  // 3. Paired and standalone unknown <qq-*> / <qq_*> tags (defense in depth).
  out = out.replace(/<(qq[-_][a-z0-9_-]+)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
  out = out.replace(/<\/?qq[-_][a-z0-9_-]+\b[^>]*\/?>/gi, '')
  // 4. Web-only bracket meme notation.
  out = out.replace(MEME_BRACKET_RE, '')
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

export function stripOurNoticeParens(text) {
  return String(text || '')
    .replace(NOTICE_PAREN_RE, '')
    .replace(UNCLOSED_NOTICE_RE, '')
    .replace(STANDALONE_HINT_RE, '')
    .replace(/【(?:群消息|私聊|频道消息|当前发言)·[^】]*】(?:：)?/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function scrubInternalVersion(text) {
  return String(text || '')
    .replace(/[（(]\s*内部代号[^）)\n]{0,40}[）)]/g, '')
    .replace(/内部代号[:：]?\s*[A-Za-z0-9_-]*/g, '')
    .replace(/人设版本[:：][^\n]{0,40}/g, '')
    .replace(INTERNAL_VERSION_RE, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

// Matches short kaomoji fragments containing distinctive non-ASCII kaomoji glyphs
// so regular Chinese parentheticals, code calls, and math expressions are untouched.
const KAOMOJI_GLYPH_RE = /[￣ﾉω皿｡•ᴗ︿¬з∠∀▽ಥдﾟ益╯╮╭✧´｀ˊˋฅ・๑ㅂ]/
const KAOMOJI_CANDIDATE_RE = /[_\s]*[（(][^()\n（），。！？：、]{1,18}[）)][^\s，。！？；：、（）()]{0,3}/g

export function stripKaomoji(text) {
  let out = String(text || '').replace(KAOMOJI_CANDIDATE_RE, (match) => {
    return KAOMOJI_GLYPH_RE.test(match) ? '' : match
  })
  return out
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([，。！？；：、,.!?;:])/g, '$1')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .trim()
}

export function cleanOutboundText(text, { triggerWord = '', stripKaomoji: removeKaomoji = false } = {}) {
  // Exact order matters: self-talk → internal tags → host notice parens → internal versions → trigger word → optional kaomoji strip.
  let out = stripSelfTalk(text)
  out = stripInternalTags(out)
  out = stripOurNoticeParens(out)
  out = scrubInternalVersion(out)
  if (triggerWord && typeof triggerWord === 'string' && triggerWord.trim()) {
    out = out.split(triggerWord.trim()).join('').trim()
  }
  if (removeKaomoji) out = stripKaomoji(out)
  return out
}

function formatTableRows(headerLine, bodyText) {
  const splitRow = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
  const header = splitRow(headerLine).filter(Boolean).join(' · ')
  const rows = bodyText
    .trim()
    .split('\n')
    .map((row) => '- ' + splitRow(row).join(' · '))
  return (header ? [header, ...rows] : rows).join('\n') + '\n'
}

export function toPlainQQ(text) {
  return String(text || '')
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, (_m, code) => String(code || '').trimEnd())
    .replace(
      /(^\|.+\|\s*\n)(?:^\|[\s:|-]+\|\s*\n)((?:^\|.+\|\s*(?:\n|$))+)/gm,
      (_m, header, body) => formatTableRows(header, body),
    )
    .replace(/^\s*[-*_]{3,}\s*$/gm, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/(^|\s)#{2,6}\s+/gm, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/(?<![\w*])\*([^*\n]+)\*(?![\w*])/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function toQQMarkdown(text) {
  let out = String(text || '')
  // Convert markdown tables preserving header row.
  out = out.replace(
    /(^\|.+\|\s*\n)(?:^\|[\s:|-]+\|\s*\n)((?:^\|.+\|\s*(?:\n|$))+)/gm,
    (_m, header, body) => formatTableRows(header, body),
  )
  // Convert fenced code blocks to blockquotes (QQ markdown rejects fences on some bots).
  out = out.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code) =>
    code
      .trimEnd()
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n'),
  )
  // Unwrap inline backticks.
  out = out.replace(/`([^`]+)`/g, '$1')
  return out.trim()
}

/**
 * UTF-8 byte-safe chunker that prefers breaking on newlines in the second half
 * and never splits Unicode surrogate pairs.
 */
export function chunkText(text, limitBytes = 4000) {
  const s = String(text || '')
  if (!s) return []
  const maxB = Math.max(16, Math.floor(Number(limitBytes) || 4000))
  if (Buffer.byteLength(s, 'utf8') <= maxB) return [s]

  const chunks = []
  let buf = ''
  let bytes = 0
  let lastNlIdx = -1
  let lastNlBytes = 0

  for (const ch of s) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxB && buf) {
      if (lastNlIdx >= 0 && lastNlBytes >= maxB * 0.5) {
        chunks.push(buf.slice(0, lastNlIdx))
        const rest = buf.slice(lastNlIdx + 1) + ch
        buf = rest
        bytes = Buffer.byteLength(buf, 'utf8')
        lastNlIdx = buf.lastIndexOf('\n')
        lastNlBytes = lastNlIdx >= 0 ? Buffer.byteLength(buf.slice(0, lastNlIdx), 'utf8') : 0
      } else {
        chunks.push(buf)
        buf = ch
        bytes = chBytes
        lastNlIdx = ch === '\n' ? 0 : -1
        lastNlBytes = 0
      }
    } else {
      if (ch === '\n') {
        lastNlIdx = buf.length
        lastNlBytes = bytes
      }
      buf += ch
      bytes += chBytes
    }
  }
  if (buf) chunks.push(buf)
  return chunks
}

/**
 * Split paragraphs ONLY on blank lines (`\n\n+`), never inside fenced code blocks.
 * Single newlines stay inside the same message.
 * Short trailing or double-short segments (`< minChars`) merge backward.
 */
export function splitByParagraph(text, maxChunks = 4, minChars = 3) {
  const t = String(text || '').trim()
  if (!t) return []

  const segs = []
  const lines = t.split(/\r?\n/)
  let cur = []
  let inFence = false

  const flush = () => {
    const s = cur.join('\n').trim()
    if (s) segs.push(s)
    cur = []
  }

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      cur.push(line)
      continue
    }
    if (!inFence && line.trim() === '') {
      flush()
    } else {
      cur.push(line)
    }
  }
  flush()

  if (segs.length <= 1) return segs

  const merged = []
  for (let i = 0; i < segs.length; i += 1) {
    const s = segs[i]
    const last = merged[merged.length - 1]
    const isLast = i === segs.length - 1
    // Merge only when the incoming segment is too short AND (previous is also short OR this is the final segment).
    const shouldMerge =
      last !== undefined &&
      s.length < minChars &&
      (last.length < minChars || isLast)
    if (shouldMerge) {
      merged[merged.length - 1] = `${last}\n\n${s}`
    } else {
      merged.push(s)
    }
  }

  const cap = Math.max(1, Math.floor(Number(maxChunks) || 4))
  if (merged.length > cap) {
    return [...merged.slice(0, cap - 1), merged.slice(cap - 1).join('\n\n')]
  }
  return merged
}

/**
 * Passive-reply budget guard:
 * Only re-chunk into `<= replyPassiveLimit` pieces when total UTF-8 bytes fit
 * within `textChunkLimit * replyPassiveLimit`. Never hard-merge beyond platform limits.
 */
export function rechunkForPassiveBudget(text, chunks, { replyPassiveLimit = 4, textChunkLimit = 4000 } = {}) {
  const budget = Math.max(1, Math.floor(Number(replyPassiveLimit) || 1))
  const perLimit = Math.max(16, Math.floor(Number(textChunkLimit) || 4000))
  if (!Array.isArray(chunks) || chunks.length <= budget) {
    return { chunks: Array.isArray(chunks) ? [...chunks] : [], rechunked: false, exceededBudget: false }
  }
  const totalBytes = Buffer.byteLength(String(text || ''), 'utf8')
  const need = Math.ceil(totalBytes / budget)
  if (need <= perLimit) {
    const merged = chunkText(text, need)
    if (merged.length <= budget) {
      return { chunks: merged, rechunked: true, exceededBudget: false, perPieceLimit: need }
    }
  }
  return { chunks: [...chunks], rechunked: false, exceededBudget: true }
}
