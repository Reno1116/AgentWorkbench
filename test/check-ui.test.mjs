import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkUi } from '../tools/check-ui.mjs'

const component = 'web/src/components/panels/Example.tsx'

function fixture(t) {
  const rootDir = mkdtempSync(fileURLToPath(new URL('./.check-ui-', import.meta.url)))
  t.after(() => rmSync(rootDir, { recursive: true }))
  const write = (path, content) => {
    const destination = join(rootDir, path)
    mkdirSync(dirname(destination), { recursive: true })
    writeFileSync(destination, content)
  }
  write('web/src/App.tsx', 'export default function App() { return null }')
  mkdirSync(join(rootDir, 'web/src/theme'))
  write(component, '')
  return { write, scan: baseline => checkUi({ rootDir, baseline }) }
}

test('clean business UI passes and shared primitives are excluded', t => {
  const { write, scan } = fixture(t)
  write('web/src/components/ui/Button.tsx', 'const button = <button />')
  write('web/src/theme/Appearance.tsx', 'const field = <Input />')
  write(component, `
    /* <button className="w-[80px]" style={{color: '#aabbcc'}} /> */
    // <input type="checkbox" />
    const view = <>
      <Button className="bg-accent max-w-[20rem]" />
      <a href="#abc">Anchor</a>
      <a href="https://example.test/page#abcdef">URL</a>
      <input onChange={event => upload(event)}
        type={'file'} />
    </>
  `)
  const result = scan()
  assert.equal(result.filesScanned, 3)
  assert.deepEqual(result.counts, {})
  assert.deepEqual(result.regressions, [])
})

test('new colors, forbidden Tailwind classes and native controls are blocked', t => {
  const { write, scan } = fixture(t)
  write('web/src/App.tsx', 'const view = <button />')
  write('web/src/theme/Appearance.tsx', 'const view = <textarea />')
  write(component, `
    const colors = ['#abc', '#123456', '#12345678']
    const url = "https://example.test"
    const view = <>
      <Button className="text-[13px] md:w-[40px] rounded-[10px] bg-[#abc] shadow-[0_0] border-[#abcdef]" />
      <input data-type="file" />
      <select />
    </>
  `)
  const { counts, regressions } = scan()
  assert.deepEqual(counts, {
    'web/src/App.tsx': { 'raw-button': 1 },
    [component]: { 'raw-hex': 5, 'arbitrary-tw': 6, 'raw-form-control': 2 },
    'web/src/theme/Appearance.tsx': { 'raw-form-control': 1 },
  })
  assert.equal(regressions.length, 5)
})

test('baseline allows existing instances and blocks increases, new rules and new files', t => {
  const { write, scan } = fixture(t)
  const baseline = { [component]: { 'raw-button': 1 } }
  write(component, 'const view = <button />')
  assert.deepEqual(scan(baseline).regressions, [])
  assert.equal(scan(baseline).baselineViolations, 1)

  write(component, 'const view = <><button /><button /><input /></>')
  const newFile = 'web/src/components/panels/New.tsx'
  write(newFile, 'const view = <button />')
  assert.deepEqual(scan(baseline).regressions, [
    { path: component, rule: 'raw-button', actual: 2, allowed: 1 },
    { path: component, rule: 'raw-form-control', actual: 1, allowed: 0 },
    { path: newFile, rule: 'raw-button', actual: 1, allowed: 0 },
  ])
})

test('ui-allow reports valid same-line and preceding-line comments with reasons', t => {
  const { write, scan } = fixture(t)
  write(component, [
    '// ui-allow: Native control required by the host',
    'const first = <button />',
    'const second = <select /> // ui-allow: Required for compatibility',
    '',
    'const third = <button /> // ui-allow:   ',
    'const fake = "// ui-allow: only a string"; const fourth = <button />',
  ].join('\r\n'))
  const result = scan()
  assert.deepEqual(result.allowances, [
    { path: component, line: 1, reason: 'Native control required by the host' },
    { path: component, line: 3, reason: 'Required for compatibility' },
  ])
  assert.deepEqual(result.regressions, [
    { path: component, rule: 'raw-button', actual: 2, allowed: 0 },
  ])
})
