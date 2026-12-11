import { createContext, useContext, useRef, useState } from 'react'
import { galaxArtifactUrl, revealGalaxArtifact } from '../../api'
import type { GalaxOptions, GalaxResult, GalaxUpgrade } from '../../types'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog'
import { Segmented } from '../ui/segmented'

export const GalaxControlContext = createContext<string | undefined>(undefined)

export function GalaxArtifactCard({ result, onUpgrade }: { result: GalaxResult; onUpgrade?: GalaxUpgrade }) {
  const token = useContext(GalaxControlContext)
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [resolution, setResolution] = useState<NonNullable<GalaxOptions['resolution']>>('1080p')
  const [upgrade, setUpgrade] = useState<'idle' | 'sending' | 'sent'>('idle')
  const [upgradeError, setUpgradeError] = useState('')
  const submitting = useRef(false)
  const { jobId, model, durationMs, artifacts } = result

  function dismissUpgrade() {
    if (submitting.current) return
    setConfirming(false)
    setUpgradeError('')
  }

  async function submitUpgrade() {
    if (!onUpgrade || submitting.current || upgrade === 'sent') return
    submitting.current = true
    setUpgrade('sending')
    setUpgradeError('')
    try {
      await onUpgrade(result, resolution)
      setConfirming(false)
      setUpgrade('sent')
    } catch (error) {
      setUpgradeError(error instanceof Error ? error.message : '升级提交失败')
      setUpgrade('idle')
    } finally { submitting.current = false }
  }

  async function reveal(filename: string) {
    if (!token) return
    setOpening(true)
    setFailed(false)
    try { await revealGalaxArtifact(token, jobId, filename) }
    catch { setFailed(true) }
    finally { setOpening(false) }
  }

  return <Card className="mt-3 space-y-2 p-2">
    {(result.isDraft || confirming) && <div className="flex flex-wrap items-center justify-between gap-2">
      {result.isDraft && <Badge variant="neutral">草稿</Badge>}
      {onUpgrade && result.isDraft && result.canUpgrade && result.remoteJobId && <Button size="sm"
        disabled={upgrade !== 'idle'} onClick={() => setConfirming(true)}>
        {upgrade === 'sending' ? '提交中…' : upgrade === 'sent' ? '已提交升级' : '升 1080p/4K'}
      </Button>}
    </div>}
    {confirming && <Dialog size="sm" label="确认升级视频" onDismiss={dismissUpgrade}>
      <DialogHeader>确认升级视频</DialogHeader>
      <DialogBody className="space-y-2">
        <p className="text-caption">复用样片（尾号 {result.remoteJobId?.slice(-6)}），按正式版消耗额度。</p>
        <Segmented label="正式版分辨率" value={resolution} options={[{ value: '1080p', label: '1080p' }, { value: '4K', label: '4K' }]}
          disabled={upgrade === 'sending'} onChange={setResolution} />
        {upgradeError && <p role="alert" className="text-caption text-danger">{upgradeError}</p>}
      </DialogBody>
      <DialogFooter>
        <Button size="sm" variant="ghost" disabled={upgrade === 'sending'} onClick={dismissUpgrade}>取消</Button>
        <Button size="sm" variant="primary" disabled={upgrade === 'sending'} onClick={() => void submitUpgrade()}>确认升级</Button>
      </DialogFooter>
    </Dialog>}
    <ul className={artifacts.length === 1 ? 'grid grid-cols-1' : 'grid grid-cols-1 gap-2 sm:grid-cols-2'}>
      {artifacts.map(({ filename, mime }, index) => {
        const url = galaxArtifactUrl(jobId, filename)
        return <li key={filename} className="min-w-0 space-y-1">
          {mime.startsWith('video/') ? <video controls preload="metadata" src={url} className="max-h-80 w-full rounded" />
            : index < 4 && <a href={url} target="_blank" rel="noreferrer" title="打开原图">
            <img src={url} alt={filename} loading="lazy" className="max-h-72 w-full rounded object-contain" />
          </a>}
          <div className="flex flex-wrap items-center gap-1">
            {index >= 4 && <span className="truncate text-caption" title={filename}>{filename}</span>}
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
    <p className="text-caption text-t2" title={jobId}>{model} · 耗时 {(durationMs / 1000).toFixed(1)}s · {jobId.slice(0, 8)}</p>
  </Card>
}
