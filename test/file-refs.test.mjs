import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileLinkPath, linkifyFileRefs } from '../web/src/lib/fileRefs.ts'

const paths = (text, ancestors) => linkifyFileRefs(text, ancestors).map(ref => ref.path)

test('recognizes filenames, relative paths, inline code, file URLs and Windows paths', () => {
  for (const [input, path] of [
    ['README.md', 'README.md'],
    ['./web/src/App.tsx', './web/src/App.tsx'],
    ['`package.json`', 'package.json'],
    ['file:///D:/tmp/a.md', 'file:///D:/tmp/a.md'],
    ['D:\\a\\b.md', 'D:\\a\\b.md'],
  ]) assert.deepEqual(paths(input), [path])
  assert.deepEqual(paths('package.json', ['p', 'code']), ['package.json'])
  const text = '见（README.md），以及 ./web/src/App.tsx。'
  for (const { start, end, path } of linkifyFileRefs(text)) assert.equal(text.slice(start, end), path)
  assert.deepEqual(paths(text), ['README.md', './web/src/App.tsx'])
})

test('ignores versions, websites, spaced filenames, slash prose and extensionless words', () => {
  for (const text of [
    'v1.2', '1.0.3', 'example.com', 'http://x.com/a.md', 'https://x.com/a.md',
    'a b.md', '见 "a b.md"', 'Makefile', 'Dockerfile', 'README.md123',
    '状态机及顶栏/输入框/侧栏布局', '轮次分隔线左/右缘对齐', '所有用户/成员消息补充了复制按钮',
    '代码块/表格', '总控/策划/开发', '2026/12/11', '30/30', 'on/off',
  ]) assert.deepEqual(paths(text), [], text)
})

test('skips code blocks, existing anchors and textarea content', () => {
  for (const parent of [['pre', 'code'], ['a', 'code'], ['textarea']]) {
    assert.deepEqual(paths('README.md', parent), [])
  }
})

test('selects local Markdown link destinations and rejects external ones', () => {
  for (const path of ['README.md', './src/main.ts', 'D:/tmp/x.txt', 'file:///D:/tmp/a.md']) {
    assert.equal(fileLinkPath(path), path)
  }
  assert.equal(fileLinkPath('./my%20file.md'), './my file.md')
  assert.equal(fileLinkPath('D:%5Ca%5Cb.md'), 'D:\\a\\b.md')
  assert.equal(fileLinkPath('https://example.com/README.md'), undefined)
  assert.equal(fileLinkPath('javascript:alert(1)'), undefined)
})

test('bounds unquoted, quoted and file URL candidates', () => {
  const longPath = 'a'.repeat(120) + '.md'
  assert.deepEqual(paths(longPath), [])
  assert.deepEqual(paths('"' + longPath + '"'), [longPath])
  assert.deepEqual(paths('file:///D:/' + longPath), ['file:///D:/' + longPath])
  assert.deepEqual(paths('file:///D:/' + 'x'.repeat(260) + '.md'), [])
})
