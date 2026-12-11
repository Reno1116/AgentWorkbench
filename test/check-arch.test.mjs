import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkArchitecture } from '../tools/check-arch.mjs'

function fixture(t, baseline = {}) {
  const workspace = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
  const rootDir = mkdtempSync(join(workspace, '.workbench-arch-'))
  t.after(() => {
    assert.equal(dirname(realpathSync(rootDir)), workspace)
    rmSync(rootDir, { recursive: true, force: true })
  })
  function write(file, source) {
    const path = join(rootDir, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, source)
  }
  mkdirSync(join(rootDir, 'web/src'), { recursive: true })
  write('server.mjs', "import './lib/control/router.mjs'\n")
  write('lib/control/router.mjs', "import './adapters/index.mjs'\n")
  return { write, check: () => checkArchitecture({ rootDir, baseline }) }
}

test('允许正常分层、现有适配器引用和恰好 400 行的文件', t => {
  const { write, check } = fixture(t)
  write('lib/control/adapters/index.mjs', "export * from './example.mjs'")
  write('lib/control/adapters/example.mjs', "import '../policy/gate.mjs'")
  write('lib/control/adapters/claude-me.mjs', "import './local-readonly.mjs'")
  write('web/src/exact.css', '\r\n'.repeat(399) + 'body {}')
  write('web/src/example.ts', [
    "// import '../../server.mjs'",
    "/* export * from '../../lib/control/router.mjs' */",
    'const text = "import(\'../../server.mjs\')"',
    'const meta = import.meta.url',
    "export * from './api'",
  ].join('\n'))
  for (const dir of ['lib/node_modules', 'web/src/dist', 'public/workbench']) {
    write(`${dir}/ignored.mjs`, '\n'.repeat(401))
    write(`${dir}/ignored.ts`, '\n'.repeat(401))
  }
  assert.deepEqual(check(), {
    errors: [], notes: [], scannedFiles: 7, baselineFiles: 0, dependencyRules: 5,
  })
})

test('拦截新增 401 行文件', t => {
  const { write, check } = fixture(t)
  write('web/src/large.tsx', '// line\r\n'.repeat(401))
  assert.deepEqual(check().errors, ['web/src/large.tsx 有 401 行，超过上限 400 行'])
})

test('基线大文件可缩短并提示收紧，增加一行即拦截', t => {
  const file = 'lib/control/rooms.mjs'
  const { write, check } = fixture(t, { [file]: 420 })
  write(file, '\n'.repeat(420))
  assert.deepEqual(check().errors, [])
  assert.deepEqual(check().notes, [])
  write(file, '\n'.repeat(419))
  assert.deepEqual(check().errors, [])
  assert.deepEqual(check().notes, [`${file} 已从 420 行降至 419 行，可收紧基线`])
  write(file, '\n'.repeat(421))
  assert.deepEqual(check().errors, [`${file} 有 421 行，超过基线 420 行`])
})

test('拦截五类依赖违规，覆盖静态导入、重导出和动态导入', t => {
  const { write, check } = fixture(t)
  write('lib/control/policy/gate.mjs', "import {\n createRoomService\n} from /* path */ '../rooms.mjs'")
  write('lib/control/adapters/example.mjs', "export * as actions from '../approvals.mjs'")
  write('lib/control/adapters/another.mjs', "const helper = import('./local-readonly.mjs')")
  write('web/src/nested/view.tsx', "export type { Room } from '../../../lib/control/rooms.mjs'")
  write('lib/control/store.mjs', "await import('../../server.mjs', { with: {} })")
  write('lib/control/review.mjs', "import '../../web/src/api.ts'")
  assert.deepEqual(check().errors, [
    '适配器横向依赖 lib/control/adapters/another.mjs → lib/control/adapters/local-readonly.mjs',
    '适配层反向依赖 lib/control/adapters/example.mjs → lib/control/approvals.mjs',
    '策略层反向依赖 lib/control/policy/gate.mjs → lib/control/rooms.mjs',
    '后端模块反向依赖 lib/control/review.mjs → web/src/api.ts',
    '后端模块反向依赖 lib/control/store.mjs → server.mjs',
    '前端直接依赖后端 web/src/nested/view.tsx → lib/control/rooms.mjs',
  ])
})
