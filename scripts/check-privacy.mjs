import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, extname, relative } from 'node:path'

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', 'tmp'])
const TEXT_EXTS = new Set(['.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.md', '.txt', '.svg', '.html', '.css'])
const PLACEHOLDER_OPENIDS = new Set([
  '0'.repeat(32),
  'A'.repeat(32),
  'F'.repeat(32),
  // Public Edge ReadAloud TTS protocol client token (not a user/bot openid).
  '6A5AA1D4EAFF4E9FB37E23D68491D6F4',
])

const RULES = [
  {
    name: 'Real-looking QQ openid (32 uppercase hex)',
    re: /\b[0-9A-F]{32}\b/g,
    allow: (m) => PLACEHOLDER_OPENIDS.has(m),
  },
  {
    name: 'Possible real QQ AppID (190xxxxxxx)',
    re: /\b190\d{7}\b/g,
  },
  {
    name: 'Non-empty plaintext secret field',
    re: /\b(?:secret|clientSecret|apiKey)\s*[:=]\s*['"](?!\s*['"])[^'"]{6,}['"]/gi,
  },
  {
    name: 'Platform token or private key header',
    re: /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/g,
  },
  {
    name: 'Hardcoded Windows user path',
    re: /[A-Za-z]:\\+Users\\+[A-Za-z0-9._-]+/gi,
  },
  {
    name: 'Hardcoded POSIX home path',
    re: /\/(?:Users|home)\/[A-Za-z0-9._-]+\//g,
  },
]

// Optionally load local-only custom sensitive terms (gitignored).
const root = process.cwd()
const localRulesFile = join(root, '.privacy-local.json')
if (existsSync(localRulesFile)) {
  try {
    const terms = JSON.parse(readFileSync(localRulesFile, 'utf8'))
    if (Array.isArray(terms)) {
      for (const term of terms) {
        if (typeof term !== 'string' || !term.trim()) continue
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        RULES.push({
          name: 'Local custom privacy term',
          re: new RegExp(escaped, 'gi'),
        })
      }
    }
  } catch (err) {
    console.error(`[check-privacy] Failed to read .privacy-local.json: ${err?.message || err}`)
    process.exit(1)
  }
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, out)
    else if (TEXT_EXTS.has(extname(name)) || name.startsWith('.git')) out.push(full)
  }
  return out
}

const files = walk(root)
const violations = []

for (const file of files) {
  const rel = relative(root, file).replace(/\\/g, '/')
  if (rel === 'scripts/check-privacy.mjs' || rel === '.privacy-local.json') continue
  const text = readFileSync(file, 'utf8')
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    for (const rule of RULES) {
      rule.re.lastIndex = 0
      let match
      while ((match = rule.re.exec(line)) !== null) {
        if (rule.allow && rule.allow(match[0])) continue
        if (rule.allowLine && rule.allowLine(line)) continue
        violations.push(`${rel}:${i + 1} [${rule.name}] matched "${match[0]}"`)
      }
    }
  }
}

if (violations.length > 0) {
  console.error('[check-privacy] Privacy violations detected:')
  for (const v of violations) console.error('  -', v)
  process.exit(1)
}

console.log(`[check-privacy] OK (${files.length} file(s) scanned, 0 violations)`)
