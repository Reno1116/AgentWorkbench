export const FONT_SPEC = {
  h1: { label: '一级标题', min: 14, max: 32 },
  h2: { label: '二级标题', min: 13, max: 28 },
  h3: { label: '三级及以下标题', min: 12, max: 24 },
  body: { label: '正文', min: 12, max: 20 },
  code: { label: '代码', min: 11, max: 20 },
  meta: { label: '消息信息', min: 10, max: 18 },
} as const

export const COLOR_SPEC = {
  heading: { label: '标题', token: '--aw-c-heading' },
  body: { label: '正文', token: '--aw-c-body' },
  inlineCode: { label: '行内代码', token: '--aw-c-inline-code' },
  inlineCodeBg: { label: '行内代码背景', token: '--aw-c-inline-code-bg' },
  codeBlock: { label: '代码块文字', token: '--aw-c-code-block' },
  muted: { label: '辅助文字', token: '--aw-c-muted' },
  link: { label: '链接', token: '--aw-c-link' },
} as const

export type FontKey = keyof typeof FONT_SPEC
export type ColorKey = keyof typeof COLOR_SPEC
type Appearance = {
  readonly v: 1
  readonly font: Readonly<Record<FontKey, number>>
  readonly color: Readonly<Record<ColorKey, string>>
}

export const DEFAULT_APPEARANCE: Appearance = {
  v: 1,
  font: { h1: 18, h2: 16, h3: 14, body: 14, code: 13, meta: 12 },
  color: {
    heading: '#ffffff', body: '#f0f0f5', inlineCode: '#e88d3a',
    inlineCodeBg: '#323036', codeBlock: '#e8e8ef', muted: '#b4b4c0', link: '#5caeff',
  },
}

const KEY = 'aw.ui.appearance.v1'
const HEX_COLOR = /^#[0-9a-f]{6}$/i
const fontKeys = Object.keys(FONT_SPEC) as FontKey[]
const colorKeys = Object.keys(COLOR_SPEC) as ColorKey[]
const listeners = new Set<() => void>()
let appearance = DEFAULT_APPEARANCE
let initialized = false

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}
}

export function normalizeAppearance(value: unknown): Appearance {
  const input = asRecord(value)
  const inputFont = asRecord(input.font)
  const inputColor = asRecord(input.color)
  const font = { ...DEFAULT_APPEARANCE.font }
  const color = { ...DEFAULT_APPEARANCE.color }
  for (const key of fontKeys) {
    const size = inputFont[key]
    const { min, max } = FONT_SPEC[key]
    if (typeof size === 'number' && Number.isFinite(size)) {
      font[key] = Math.min(max, Math.max(min, Math.round(size)))
    }
  }
  for (const key of colorKeys) {
    const hex = inputColor[key]
    if (typeof hex === 'string' && HEX_COLOR.test(hex)) color[key] = hex.toLowerCase()
  }
  return { v: 1, font, color }
}

export function loadAppearance(): Appearance {
  try {
    const saved = asRecord(JSON.parse(window.localStorage.getItem(KEY) ?? 'null'))
    return saved.v === 1 ? normalizeAppearance(saved) : DEFAULT_APPEARANCE
  } catch {
    return DEFAULT_APPEARANCE
  }
}

export function applyAppearance(value: Appearance): void {
  const style = document.documentElement.style
  for (const key of fontKeys) style.setProperty(`--aw-fs-${key}`, `${value.font[key]}px`)
  for (const key of colorKeys) style.setProperty(COLOR_SPEC[key].token, value.color[key])
}

export function getAppearanceSnapshot(): Appearance {
  return appearance
}

export function subscribeAppearance(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function publish(value: Appearance): void {
  appearance = value
  applyAppearance(value)
  listeners.forEach(listener => listener())
}

export function setAppearance(value: Appearance): void {
  const normalized = normalizeAppearance(value)
  try {
    window.localStorage.setItem(KEY, JSON.stringify(normalized))
  } catch {
    // Keep live settings usable when storage is unavailable.
  }
  publish(normalized)
}

export function resetAppearance(): void {
  try {
    window.localStorage.removeItem(KEY)
  } catch {
    // Reset the current page even if storage is unavailable.
  }
  publish(DEFAULT_APPEARANCE)
}

export function initAppearance(): void {
  if (initialized) return
  initialized = true
  publish(loadAppearance())
  window.addEventListener('storage', event => {
    if ((event.key === KEY || event.key === null) && event.storageArea === window.localStorage) {
      publish(loadAppearance())
    }
  })
}
