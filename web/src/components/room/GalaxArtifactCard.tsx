import { createContext, useContext, useState } from 'react'
import { galaxArtifactUrl, revealGalaxArtifact } from '../../api'
import type { GalaxResult } from '../../types'
import { Button } from '../ui/button'

export const GalaxControlContext = createContext<string | undefined>(undefined)

export function GalaxArtifactCard({ result }: { result: GalaxResult }) {
  const token = useContext(GalaxControlContext)
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const { jobId, model, durationMs, artifacts } = result

  async function reveal(filename: string) {
    if (!token) return
    setOpening(true)
    setFailed(false)
    try { await revealGalaxArtifact(token, jobId, filename) }
    catch { setFailed(true) }
    finally { setOpening(false) }
  }

  return <div className="mt-3 space-y-2 rounded-md border border-line p-2">
    <ul className={artifacts.length === 1 ? 'grid grid-cols-1' : 'grid grid-cols-1 gap-2 sm:grid-cols-2'}>
      {artifacts.map(({ filename }, index) => {
        const url = galaxArtifactUrl(jobId, filename)
        return <li key={filename} className="min-w-0 space-y-1">
          {index < 4 && <a href={url} target="_blank" rel="noreferrer" title="打开原图">
            <img src={url} alt={filename} loading="lazy" className="max-h-72 w-full rounded object-contain" />
          </a>}
          <div className="flex flex-wrap items-center gap-1">
            {index >= 4 && <span className="truncate text-xs" title={filename}>{filename}</span>}
            <Button variant="ghost" size="sm" asChild>
              <a href={galaxArtifactUrl(jobId, filename, true)} download aria-label={`下载 ${filename}`}>下载</a>
            </Button>
            <Button variant="ghost" size="sm" disabled={!token || opening} onClick={() => void reveal(filename)}>
              打开文件夹
            </Button>
          </div>
        </li>
      })}
    </ul>
    {failed && <p role="status" className="text-xs text-danger">无法打开文件夹</p>}
    <p className="text-xs text-t2" title={jobId}>{model} · 耗时 {(durationMs / 1000).toFixed(1)}s · {jobId.slice(0, 8)}</p>
  </div>
}
