import { readFileSync, readdirSync } from 'node:fs'
import { extname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const lineLimit = 400
const ignored = new Set(['node_modules', 'dist'])
const adapters = 'lib/control/adapters/'
const policy = 'lib/control/policy/'
const orchestration = new Set(['router', 'rooms', 'changes', 'approvals', 'review']
  .map(name => `lib/control/${name}.mjs`))

// Pin existing references by source and target. New consumers need a boundary decision.
const adapterReferences = new Map([
  ['anthropic-messages', ['openai-chat']],
  ['claude-gala', ['codex-app', 'claude-stream', 'gemini', 'local-readonly']],
  ['claude-me', ['claude-stream', 'gemini', 'local-readonly']],
  ['claude-stream', ['local-readonly']],
  ['codex-app', ['local-readonly']],
  ['codex-gala', ['codex-app']],
  ['codex-me', ['codex-app']],
  ['gemini', ['local-readonly', 'codex-app']],
  ['glm', ['openai-chat']],
].map(([source, targets]) => [
  `${adapters}${source}.mjs`,
  new Set(targets.map(target => `${adapters}${target}.mjs`)),
]))

const dependencyRules = [
  ['策略层反向依赖', (source, target) =>
    source.startsWith(policy) &&
    (orchestration.has(target) || target.startsWith(adapters) || target === 'server.mjs')],
  ['适配层反向依赖', (source, target) =>
    source.startsWith(adapters) && (orchestration.has(target) || target === 'server.mjs')],
  ['适配器横向依赖', (source, target) =>
    source.startsWith(adapters) && target.startsWith(adapters) && source !== target &&
    source !== `${adapters}index.mjs` && !adapterReferences.get(source)?.has(target)],
  ['前端直接依赖后端', (source, target) =>
    source.startsWith('web/src/') && (target.startsWith('lib/') || target === 'server.mjs')],
  ['后端模块反向依赖', (source, target) =>
    source.startsWith('lib/') && (target === 'server.mjs' || target.startsWith('web/'))],
]

function* sourceFiles(rootDir, directory, extensions) {
  for (const entry of readdirSync(join(rootDir, directory), { withFileTypes: true })) {
    const file = posix.join(directory, entry.name)
    if (ignored.has(entry.name) || file === 'public/workbench') continue
    if (entry.isDirectory()) yield* sourceFiles(rootDir, file, extensions)
    if (entry.isFile() && extensions.includes(extname(file))) yield file
  }
}

function countLines(source) {
  if (!source) return 0
  return source.split(/\r\n|[\r\n]/u).length - Number(/[\r\n]$/u.test(source))
}

function* moduleSpecifiers(source) {
  // Keep strings as tokens and skip comments and template text before matching ESM clauses.
  const tokens = [...source.matchAll(/\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|[$\w]+|[^\s]/gu)]
    .map(match => match[0])
    .filter(token => !token.startsWith('//') && !token.startsWith('/*'))

  for (let i = 0; i < tokens.length; i++) {
    const keyword = tokens[i]
    if ((keyword !== 'import' && keyword !== 'export') || tokens[i - 1] === '.') continue

    let cursor = i + 1
    if (keyword === 'import' && tokens[cursor] === '(') {
      if (tokens[cursor + 2] === ')' || tokens[cursor + 2] === ',') yield tokens[cursor + 1]
      continue
    }
    if (keyword === 'import' && /^['"]/u.test(tokens[cursor] ?? '')) {
      yield tokens[cursor]
      continue
    }

    if (tokens[cursor] === 'type' && !['from', ','].includes(tokens[cursor + 1])) cursor++
    if (keyword === 'import' && /^[$\w]+$/u.test(tokens[cursor] ?? '')) {
      cursor++
      if (tokens[cursor] === ',') cursor++
    }
    if (tokens[cursor] === '{') {
      const end = tokens.indexOf('}', cursor + 1)
      if (end === -1) continue
      cursor = end + 1
    } else if (tokens[cursor] === '*') {
      cursor += tokens[cursor + 1] === 'as' ? 3 : 1
    } else if (keyword === 'export') {
      continue
    }
    if (tokens[cursor] === 'from' && /^['"]/u.test(tokens[cursor + 1] ?? '')) {
      yield tokens[cursor + 1]
    }
  }
}

function dependencyTarget(file, literal) {
  if (!/^(['"])\.\.?\//u.test(literal ?? '')) return null
  const specifier = literal.slice(1, -1).split(/[?#]/u, 1)[0]
  return posix.join(posix.dirname(file), specifier)
}

export function checkArchitecture({ rootDir, baseline }) {
  const files = [
    'server.mjs',
    ...sourceFiles(rootDir, 'lib', ['.mjs']),
    ...sourceFiles(rootDir, 'web/src', ['.ts', '.tsx', '.css']),
  ].sort()
  const errors = []
  const notes = []
  for (const file of files) {
    const source = readFileSync(join(rootDir, file), 'utf8')
    const lines = countLines(source)
    const hasBaseline = Object.hasOwn(baseline, file)
    const limit = hasBaseline ? baseline[file] : lineLimit
    if (lines > limit) {
      errors.push(`${file} 有 ${lines} 行，超过${hasBaseline ? '基线' : '上限'} ${limit} 行`)
    } else if (hasBaseline && lines < limit) {
      notes.push(`${file} 已从 ${limit} 行降至 ${lines} 行，可收紧基线`)
    }
    if (extname(file) === '.css') continue
    for (const literal of moduleSpecifiers(source)) {
      const target = dependencyTarget(file, literal)
      if (!target) continue
      for (const [label, violates] of dependencyRules) {
        if (violates(file, target)) errors.push(`${label} ${file} → ${target}`)
      }
    }
  }
  return {
    errors,
    notes,
    scannedFiles: files.length,
    baselineFiles: Object.keys(baseline).length,
    dependencyRules: dependencyRules.length,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const rootDir = fileURLToPath(new URL('../', import.meta.url))
    const baseline = JSON.parse(readFileSync(new URL('./arch-baseline.json', import.meta.url), 'utf8'))
    const result = checkArchitecture({ rootDir, baseline })
    console.log(`架构检查${result.errors.length ? '失败' : '通过'} · 扫描文件 ${result.scannedFiles} 个 · 基线大文件 ${result.baselineFiles} 个 · 依赖规则 ${result.dependencyRules} 条`)
    for (const note of result.notes) console.log(note)
    for (const error of result.errors) console.error(error)
    if (result.errors.length) process.exitCode = 1
  } catch (error) {
    console.error(`架构检查无法完成。${error.message}`)
    process.exitCode = 1
  }
}
