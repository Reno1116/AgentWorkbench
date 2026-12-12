import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createElement } from '../web/node_modules/react/index.js'
import { renderToStaticMarkup } from '../web/node_modules/react-dom/server.node.js'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'
import { createActivityFeed } from '../web/src/lib/activity-feed.ts'

const vite = await createServer({
  configFile: false,
  root: fileURLToPath(new URL('../web/', import.meta.url)),
  optimizeDeps: { noDiscovery: true },
  resolve: { alias: { '@': fileURLToPath(new URL('../web/src', import.meta.url)) } },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
})
after(() => vite.close())
const { RoomMessages } = await vite.ssrLoadModule('/src/components/room/MessageList.tsx')
const { CompletedSteps } = await vite.ssrLoadModule('/src/components/room/RunActivity.tsx')

function room() {
  const stream = new EventTarget(), controller = new AbortController()
  const feed = createActivityFeed()
  const messages = []
  feed.bind(stream, controller.signal, ({ message }) => messages.push(message))
  return {
    feed, messages, controller,
    emit: (name, body) => stream.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(body) })),
    render: () => renderToStaticMarkup(createElement(RoomMessages, {
      activity: feed, messages: [...messages], members: [], allMembers: [],
    })),
  }
}

const a = {
  memberId: 'claude-me', memberLabel: '个人助手', runId: 'a', startedAt: new Date().toISOString(),
  steps: [{ kind: 'thinking', elapsedMs: 0 }, { kind: 'text', text: '第一段', elapsedMs: 10 }],
}
const b = { ...a, memberId: 'codex-me', memberLabel: '另一位助手', runId: 'b', steps: [] }

test('live snapshots replace each run independently without creating durable messages', () => {
  const { emit, render, messages, feed } = room()
  emit('hello', {})
  emit('activity', a)
  assert.match(render(), /正在思考.*第一段/s)
  emit('activity', b)
  const steps = [
    { kind: 'thinking', elapsedMs: 0, endMs: 2000 },
    { kind: 'text', text: '第一段更新', elapsedMs: 2100 },
    { kind: 'tool', id: 'read', label: '读取文件', detail: '<script>示例</script>', elapsedMs: 2200, endMs: 2400 },
    { kind: 'tool', id: 'run', label: '运行命令', failed: true, elapsedMs: 2400, endMs: 2600 },
  ]
  emit('activity', { ...a, steps: [...steps, { kind: 'text', text: '测试回复', elapsedMs: 3000 }] })
  assert.deepEqual(messages, [])
  const html = render()
  assert.match(html, /个人助手.*思考.*2 秒.*第一段更新.*读取文件.*已完成.*&lt;script&gt;.*运行命令.*失败.*测试回复.*另一位助手/s)
  assert.doesNotMatch(html, /正在思考|<script>/)
  assert.equal(html.match(/第一段/g).length, 1)
  emit('message', { seq: 7, message: { ...a, id: 'm_7', role: 'member', text: '测试回复', steps } })
  emit('activity', a)
  assert.deepEqual(feed.getSnapshot(), [b])
  assert.deepEqual(messages.map(item => item.text), ['测试回复'])
  const trace = renderToStaticMarkup(createElement(CompletedSteps, { steps: messages[0].steps }))
  assert.match(trace, /<details class="run-trace"><summary>执行过程/)
  assert.doesNotMatch(trace, /测试回复/)
})

test('reconnect replaces stale runs, cancellation clears a single preview and switch discards late events', () => {
  const { emit, controller, feed, messages } = room()
  emit('activity', a)
  emit('hello', {})
  assert.deepEqual(feed.getSnapshot(), [])
  emit('activity', a)
  emit('activity', b)
  emit('activity', { runId: 'b', closed: true })
  assert.deepEqual(feed.getSnapshot(), [a])
  controller.abort()
  emit('activity', a)
  emit('message', { seq: 9, message: { runId: 'a' } })
  assert.deepEqual(feed.getSnapshot(), [])
  assert.deepEqual(messages, [])
})
