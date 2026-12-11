import { createContext, useContext, useRef, useState } from 'react'
import { GalaxArtifactMedia } from './GalaxArtifactMedia'
import type { GalaxOptions, GalaxResult, GalaxUpgrade } from '../../types'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { Card } from '../ui/card'
import { Dialog, DialogBody, DialogFooter, DialogHeader } from '../ui/dialog'
import { Segmented } from '../ui/segmented'

export const GalaxControlContext = createContext<string | undefined>(undefined)

export function GalaxArtifactCard({ result, onUpgrade }: { result: GalaxResult; onUpgrade?: GalaxUpgrade }) {
  const token = useContext(GalaxControlContext)
  const [copyStatus, setCopyStatus] = useState('')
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

  async function copyAssetId() {
    if (!result.remoteAssetId) return
    try {
      await navigator.clipboard.writeText(result.remoteAssetId)
      setCopyStatus('已复制')
    } catch { setCopyStatus('请选中 ID 手动复制') }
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
    {result.remoteAssetId && <div className="flex flex-wrap items-center gap-2">
      <span className="text-caption text-t2">Asset ID</span>
      <code className="select-all break-all text-body">{result.remoteAssetId}</code>
      <Button variant="ghost" size="sm" onClick={() => void copyAssetId()}>复制 ID</Button>
      {copyStatus && <span role="status" className="text-caption text-t2">{copyStatus}</span>}
    </div>}
    {!!artifacts.length && <GalaxArtifactMedia jobId={jobId} artifacts={artifacts} token={token} />}
    <p className="text-caption text-t2" title={jobId}>{model} · 耗时 {(durationMs / 1000).toFixed(1)}s · {jobId.slice(0, 8)}</p>
  </Card>
}
