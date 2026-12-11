import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

function tsxFiles(directory, { recursive = false, skip = '' } = {}) {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name)
    if (entry.isDirectory() && recursive && entry.name !== skip) return tsxFiles(path, { recursive })
    return entry.isFile() && entry.name.endsWith('.tsx') ? [path] : []
  })
}

const blank = text => text.replace(/[^\r\n]/g, ' ')
const stringLiteral = /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`/.source
const commentsOrStrings = new RegExp(stringLiteral + '|\\/\\*[\\s\\S]*?\\*\\/|\\/\\/[^\\r\\n]*', 'g')

function withoutComments(source) {
  const allowances = new Map()
  const code = source.replace(commentsOrStrings, (match, offset) => {
    if (!match.startsWith('//') && !match.startsWith('/*')) return match
    const reason = /^\/\/[ \t]*ui-allow:[ \t]*(.*)$/.exec(match)?.[1].trim()
    if (reason) allowances.set(source.slice(0, offset).split('\n').length, reason)
    return blank(match)
  })
  return { code, allowances }
}

function isFileInput(attributes) {
  // Skip JSX expressions when finding the type and the end of the tag.
  const tokens = new RegExp(stringLiteral + '|[\\w:-]+|[^\\s]', 'g')
  let braces = 0
  for (const { 0: token, index } of attributes.matchAll(tokens)) {
    if (token === '{') braces++
    if (token === '}') braces--
    if (braces) continue
    if (token === '>') return false
    if (token === 'type' && /^\s*=\s*(?:"file"|'file'|\{\s*(?:"file"|'file')\s*\})/.test(attributes.slice(index + token.length))) return true
  }
  return false
}

function scanFile(source) {
  const { code, allowances } = withoutComments(source)
  const lineStarts = [0, ...Array.from(code.matchAll(/\n/g), match => match.index + 1)]
  const counts = {}
  function count(rule, matches, skip = () => false) {
    let line = 1
    for (const match of matches) {
      while (line < lineStarts.length && lineStarts[line] <= match.index) line++
      if (allowances.has(line) || allowances.has(line - 1) || skip(match)) continue
      counts[rule] = (counts[rule] ?? 0) + 1
    }
  }

  const withoutUrls = code
    .replace(/(?:\b[a-z][\w+.-]*:\/\/|(?<![\w/])(?:\/|\.\.?\/))[^ \t\r\n"'`<>{}()[\]]*#[\w.-]+/gi, blank)
    .replace(/\b(?:href|src|to|action)\s*=\s*(?:\{\s*)?(["'`])[^"'`\r\n]*#[\w.-]+[^"'`\r\n]*\1/g, blank)
  count('raw-hex', withoutUrls.matchAll(/#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\b/gi))
  count('arbitrary-tw', code.matchAll(/(?<![\w-])(?:text-\[|w-\[|rounded-\[|bg-\[#|shadow-\[|border-\[#)/g))
  count('raw-button', code.matchAll(/<button\b/g))
  count('raw-form-control', code.matchAll(/<(input|select|textarea)\b/g),
    match => match[1] === 'input' && isFileInput(code.slice(match.index + match[0].length)))

  return { counts, allowances }
}

export function checkUi({ rootDir, baseline = {} }) {
  const src = join(rootDir, 'web', 'src')
  const files = [
    join(src, 'App.tsx'),
    ...tsxFiles(join(src, 'components'), { recursive: true, skip: 'ui' }),
    ...tsxFiles(join(src, 'theme')),
  ].sort()
  const counts = {}
  const allowances = []
  const regressions = []
  let baselineViolations = 0
  for (const file of files) {
    const path = relative(rootDir, file).split(sep).join('/')
    const scanned = scanFile(readFileSync(file, 'utf8'))
    for (const [line, reason] of scanned.allowances) allowances.push({ path, line, reason })
    if (Object.keys(scanned.counts).length) counts[path] = scanned.counts
    for (const [rule, actual] of Object.entries(scanned.counts)) {
      const allowed = baseline[path]?.[rule] ?? 0
      baselineViolations += Math.min(actual, allowed)
      if (actual > allowed) regressions.push({ path, rule, actual, allowed })
    }
  }
  const baselineTotal = Object.values(baseline).reduce((total, rules) =>
    total + Object.values(rules).reduce((sum, count) => sum + count, 0), 0)
  return { filesScanned: files.length, counts, allowances, regressions, baselineViolations, baselineTotal }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootDir = fileURLToPath(new URL('../', import.meta.url))
  const baseline = JSON.parse(readFileSync(new URL('./ui-baseline.json', import.meta.url), 'utf8'))
  const result = checkUi({ rootDir, baseline })
  console.log('[check-ui] Scanned %d files | baseline violations %d/%d | ui-allow %d | increases %d',
    result.filesScanned, result.baselineViolations, result.baselineTotal, result.allowances.length, result.regressions.length)
  for (const { path, line, reason } of result.allowances) console.log(`  ${path}:${line} ui-allow: ${reason}`)
  for (const { path, rule, actual, allowed } of result.regressions) {
    console.error(`  ${path} ${rule}: ${actual} (baseline ${allowed}, +${actual - allowed})`)
  }
  if (result.regressions.length) process.exitCode = 1
}
