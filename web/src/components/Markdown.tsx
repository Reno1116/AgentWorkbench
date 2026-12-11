import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { createElement, useMemo, useState, type ReactNode } from 'react'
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

function renderNode(node: Node, key: number): ReactNode {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent
  if (!(node instanceof HTMLElement)) return null
  const tag = node.localName
  const children = Array.from(node.childNodes, (child, index) => renderNode(child, index))
  if (tag === 'pre') {
    const language = /^language-([a-z0-9#+-]{1,24})$/i.exec(node.firstElementChild?.className ?? '')?.[1] ?? ''
    return <CodeBlock key={key} code={node.textContent ?? ''} language={language} />
  }
  if (tag === 'a') {
    const href = node.getAttribute('href')
    if (!href || !/^(?:https?:\/\/|mailto:)/i.test(href)) return <span key={key}>{children}</span>
    return <a key={key} href={href} target="_blank" rel="noopener noreferrer">{children}</a>
  }
  if (tag === 'table') return <div className="markdown-table" tabIndex={0} key={key}><table>{children}</table></div>
  if (tag === 'ol') return <ol key={key} start={Number(node.getAttribute('start')) || 1}>{children}</ol>
  return createElement(tag, { key }, ...children)
}

export function Markdown({ text }: { text: string }) {
  const children = useMemo(() => {
    const html = marked.parse(text, { async: false, gfm: true, breaks: true })
    const clean = DOMPurify.sanitize(html, {
      ALLOWED_TAGS: tags, ALLOWED_ATTR: ['href', 'start', 'class'], ALLOW_DATA_ATTR: false,
      ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
    })
    return Array.from(clean.childNodes, renderNode)
  }, [text])
  return <div className="markdown tabular-nums">{children}</div>
}
