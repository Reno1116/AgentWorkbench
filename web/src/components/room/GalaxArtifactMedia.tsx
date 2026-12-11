import { useRef, useState } from 'react'
import { galaxArtifactUrl, revealGalaxArtifact } from '../../api'
import type { GalaxArtifact } from '../../types'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'

function mediaKind({ kind, mime, filename }: GalaxArtifact): NonNullable<GalaxArtifact['kind']> {
  if (kind) return kind
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  return mime === 'application/zip' || /\.zip$/i.test(filename) ? 'zip' : 'model3d'
}

function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`
}

export function GalaxArtifactMedia({ jobId, artifacts, token }: {
  jobId: string; artifacts: GalaxArtifact[]; token?: string
}) {
  const revealing = useRef(false)
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)

  async function reveal(filename: string) {
    if (!token || revealing.current) return
    revealing.current = true
    setOpening(true)
    setFailed(false)
    try { await revealGalaxArtifact(token, jobId, filename) }
    catch { setFailed(true) }
    finally { revealing.current = false; setOpening(false) }
  }

  return <>
    <ul className={artifacts.length > 1 ? 'grid grid-cols-1 gap-2 sm:grid-cols-2' : 'grid grid-cols-1'}>
      {artifacts.map(artifact => {
        const { filename, bytes } = artifact
        const kind = mediaKind(artifact)
        const url = galaxArtifactUrl(jobId, filename)
        return <li key={filename} className={kind === 'image' ? 'min-w-0 space-y-1' : 'col-span-full min-w-0 space-y-1'}>
          {kind === 'image' && <a href={url} target="_blank" rel="noreferrer" title="打开原图">
            <img src={url} alt={filename} loading="lazy" className="max-h-72 w-full rounded object-contain" />
          </a>}
          {kind === 'video' && <video controls preload="metadata" src={url} className="max-h-80 w-full rounded" />}
          {kind === 'audio' && <audio controls preload="metadata" src={url} className="w-full" aria-label={filename} />}
          <div className="flex flex-wrap items-center gap-1">
            {(kind === 'zip' || kind === 'model3d') && <>
              <Badge variant="neutral">{kind === 'zip' ? 'ZIP' : '3D'}</Badge>
              <span className="text-caption text-t2">{fileSize(bytes)}</span>
            </>}
            {(kind === 'audio' || kind === 'zip' || kind === 'model3d') &&
              <span className="min-w-0 truncate text-caption" title={filename}>{filename}</span>}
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
    {failed && <p role="status" className="text-caption text-danger">无法打开文件夹</p>}
  </>
}
