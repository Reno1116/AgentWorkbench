import DOMPurify from 'dompurify'
import { Lexer, marked, type Tokens } from 'marked'
import { createContext, createElement, useContext, useMemo, useState, type MouseEvent, type ReactNode } from 'react'
import { fileLinkPath, linkifyFileRefs } from '../lib/fileRefs'
import { Icon } from './Icon'

const tags = ['a', 'b', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i',
  'li', 'ol', 'p', 'pre', 's', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul']

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [copied, setCopied] = useState('')
  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopied('已复制')
    } catch { setCopied('复制失败') }
  }
  return <div className="code-block bg-sunken">
    <div className="code-tools"><span>{language || '代码'}</span>
      <button className="quiet-button copy-code" type="button" onClick={() => void copy()}><Icon name="copy" size={14} />{copied || '复制'}</button>
    </div>
    <pre tabIndex={0}><code>{code}</code></pre>
  </div>
}

type FileInteractions = {
  inspect: (path: string) => void
  menu: (path: string, event: MouseEvent<HTMLAnchorElement>) => void
}
export const FileInteractionContext = createContext<FileInteractions | null>(null)

function fileAnchor(path: string, children: ReactNode, key: number, interactions: FileInteractions, linkDepth: number) {
  return <a key={key} className="aw-file-link" data-aw-file={path} href="#" onClick={event => {
    event.preventDefault()
    if (linkDepth === 0) interactions.inspect(path)
  }} onContextMenu={event => {
    event.preventDefault()
    event.stopPropagation()
    interactions.menu(path, event)
  }}>{children}</a>
}

function renderFileText(text: string, interactions: FileInteractions | null, linkDepth: number, ancestors: string[] = []) {
  if (!interactions) return text
  const fragments: ReactNode[] = []
  let position = 0
  for (const { path, start, end } of linkifyFileRefs(text, ancestors)) {
    fragments.push(text.slice(position, start), fileAnchor(path, text.slice(start, end), start, interactions, linkDepth))
    position = end
  }
  return position ? [...fragments, text.slice(position)] : text
}

export function FileText({ text }: { text: string }) {
  const interactions = useContext(FileInteractionContext)
  if (!interactions || !text.includes('](')) return renderFileText(text, interactions, 0)
  return Lexer.lexInline(text).map((token, index) => {
    if (token.type !== 'link') return renderFileText(token.raw, interactions, 0)
    const { href, raw } = token as Tokens.Link
    const path = fileLinkPath(href)
    return path ? fileAnchor(path, raw, index, interactions, 0) : raw
  })
}

function renderNode(node: Node, key: number, interactions: FileInteractions | null, linkDepth: number, ancestors: string[] = []): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) {
    const text = node.textContent ?? ''
    const parts = renderFileText(text, interactions, linkDepth, ancestors)
    return typeof parts === 'string' ? parts : <span key={key}>{parts}</span>
  }
  if (!(node instanceof HTMLElement)) return null
  const tag = node.localName
  if (tag === 'pre') {
    const language = /^language-([a-z0-9#+-]{1,24})$/i.exec(node.firstElementChild?.className ?? '')?.[1] ?? ''
    return <CodeBlock key={key} code={node.textContent ?? ''} language={language} />
  }
  const children = Array.from(node.childNodes, (child, index) => renderNode(child, index, interactions, linkDepth, [...ancestors, tag]))
  if (tag === 'a') {
    const href = node.getAttribute('href')
    const path = href && fileLinkPath(href)
    if (path && interactions) return fileAnchor(path, children, key, interactions, linkDepth)
    if (!href || !/^(?:https?:\/\/|mailto:)/i.test(href)) return <span key={key}>{children}</span>
    return <a key={key} href={href} target="_blank" rel="noopener noreferrer">{children}</a>
  }
  if (tag === 'table') return <div className="markdown-table" tabIndex={0} key={key}><table>{children}</table></div>
  if (tag === 'ol') return <ol key={key} start={Number(node.getAttribute('start')) || 1}>{children}</ol>
  return createElement(tag, { key }, ...children)
}

export function Markdown({ text, linkDepth = 0 }: { text: string; linkDepth?: number }) {
  const interactions = useContext(FileInteractionContext)
  const children = useMemo(() => {
    const html = marked.parse(text, { async: false, gfm: true, breaks: true })
    const clean = DOMPurify.sanitize(html, {
      ALLOWED_TAGS: tags, ALLOWED_ATTR: ['href', 'start', 'class'], ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
      ALLOWED_URI_REGEXP: /^(?:https?:\/\/|mailto:|file:\/\/|[a-z]:(?:[\\/]|%5c|%2f)|[^:]*$)/i,
    })
    return Array.from(clean.childNodes, (node, index) => renderNode(node, index, interactions, linkDepth))
  }, [text, interactions, linkDepth])
  return <div className="markdown tabular-nums">{children}</div>
}
