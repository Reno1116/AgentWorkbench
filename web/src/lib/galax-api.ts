import type { GalaxResult, GalaxSendOptions } from '../types'

const galax = '/api/control/galax'

export function galaxArtifactUrl(jobId: string, filename: string, download = false) {
  return galax + '/artifacts/' + encodeURIComponent(jobId) + '/' + encodeURIComponent(filename) + (download ? '?download=1' : '')
}

export function buildGalaxUpgradePayload(result: GalaxResult, resolution: '1080p' | '4K'): GalaxSendOptions & { text: string } {
  const modelKey = result.modelKey === undefined ? result.model : result.modelKey
  return {
    text: `将视频草稿升级为 ${resolution}`,
    mentions: ['galax'],
    galax: {
      modality: 'video',
      mode: 'upgrade',
      draftJobId: result.remoteJobId!,
      resolution,
      model: modelKey && /^[a-z0-9._-]{1,64}$/i.test(modelKey) ? modelKey : undefined,
    },
  }
}
