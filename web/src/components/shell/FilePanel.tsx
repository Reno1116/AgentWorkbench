import { useEffect, useState } from 'react'
import { ArrowLeft, Copy, FolderOpen } from 'lucide-react'
import { getFileMeta, openFile } from '../../api'
import { fileName } from '../../lib/fileRefs'
import type { FileMeta, FileOpenMode, FileTarget } from '../../types'
import { Markdown } from '../Markdown'
import { Button } from '../ui/button'

export function FilePanel({ target, token, back }: { target: FileTarget; token: string; back: () => void }) {
  const [meta, setMeta] = useState<FileMeta>()
  const [error, setError] = useState('')
  const [pending, setPending] = useState<FileOpenMode>()
  const [notice, setNotice] = useState('')
  const { rootId, rootKind, path } = target

  useEffect(() => {
    const controller = new AbortController()
    void getFileMeta(token, { rootId, rootKind, path }, controller.signal).then(result => {
      if (!controller.signal.aborted) setMeta(result)
    }).catch(error => {
      if (!controller.signal.aborted) setError(error.message)
    })
    return () => controller.abort()
  }, [token, rootId, rootKind, path])

  async function launch(mode: FileOpenMode) {
    setPending(mode)
    setNotice('')
    try { await openFile(token, target, mode) }
    catch (error) { setNotice(error instanceof Error ? error.message : '文件操作失败') }
    finally { setPending(undefined) }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(meta?.absPath ?? path)
      setNotice('已复制路径')
    } catch { setNotice('复制路径失败') }
  }

  const appLabel = pending === 'open' ? '正在打开…' : '用默认应用打开'
  return <>
    <header className="shrink-0 border-b border-line p-3">
      <div className="flex flex-wrap items-center justify-between gap-1">
        <Button variant="ghost" size="sm" data-drawer-focus onClick={back}><ArrowLeft size={14} />返回</Button>
        <Button variant="primary" size="sm" disabled={!meta || Boolean(pending)} onClick={() => void launch('open')}>{appLabel}</Button>
      </div>
      <div className="mt-2 flex items-start gap-1">
        <div className="min-w-0 flex-1">
          <h2 className="wb-title-lg wrap-anywhere">{meta?.name ?? fileName(path)}</h2>
          <p className="wb-caption wrap-anywhere text-t2">{meta?.absPath ?? path}</p>
        </div>
        <Button variant="ghost" size="icon" title="打开所在路径" aria-label="打开所在路径"
          disabled={!meta || Boolean(pending)} onClick={() => void launch('reveal')}><FolderOpen size={15} /></Button>
        <Button variant="ghost" size="icon" title="复制路径" aria-label="复制路径" onClick={() => void copy()}><Copy size={15} /></Button>
      </div>
      {notice && <p role="status" className="wb-caption mt-2 wrap-anywhere">{notice}</p>}
    </header>
    <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-3">
      {error ? <p role="alert" className="text-danger wrap-anywhere">{error}</p>
        : !meta ? <p role="status" className="text-t2">正在读取文件…</p>
          : meta.kind === 'markdown' ? <Markdown text={meta.content ?? ''} linkDepth={1} />
            : meta.kind === 'binary' ? <div className="grid gap-3 rounded-md border border-line p-3">
              <p>二进制文件无法在此预览。</p>
              <Button size="sm" disabled={Boolean(pending)} onClick={() => void launch('open')}>{appLabel}</Button>
            </div>
              : <>
                {meta.truncated && <p className="mb-2 text-t2">文件超过 512 KB，仅预览前 64 KB。</p>}
                <pre tabIndex={0} className="m-0 text-sm font-mono">{meta.content}</pre>
              </>}
    </div>
  </>
}
