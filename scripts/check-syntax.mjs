import { readdirSync, statSync } from 'node:fs'
import { join, extname } from 'node:path'
import { spawnSync } from 'node:child_process'

const ROOTS = ['src', 'scripts', 'test']
const EXTS = new Set(['.js', '.mjs', '.cjs'])

function collect(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === '.git') continue
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) collect(full, out)
    else if (EXTS.has(extname(name))) out.push(full)
  }
  return out
}

const files = ROOTS.flatMap((root) => collect(root))
let failed = 0

for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { stdio: 'pipe', encoding: 'utf8' })
  if (res.status !== 0) {
    failed += 1
    console.error(`[check-syntax] FAIL: ${file}\n${res.stderr}`)
  }
}

if (failed > 0) {
  console.error(`[check-syntax] ${failed}/${files.length} file(s) failed`)
  process.exit(1)
}

console.log(`[check-syntax] OK (${files.length} file(s) checked)`)
