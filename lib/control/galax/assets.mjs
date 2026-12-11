import { rename } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { artifactKind, artifactMime } from '../galax-core.mjs';
import { ControlError } from '../security.mjs';

const downloadFile = 'asset.bin';
const extensions = ['png', 'jpg', 'webp', 'gif', 'mp4', 'webm', 'mp3', 'wav', 'ogg', 'm4a',
  'zip', 'glb', 'gltf', 'fbx', 'obj', 'stl'];
const invalid = message => new ControlError(400, 'INVALID_GALAX_INPUT', message);

export function buildCommand({ dir, options, attachments = [] }) {
  const { intent, assetId } = options;
  const tail = ['--json', '--no-input'];
  if (intent === 'upload') {
    const path = attachments[0]?.absPath;
    const kind = path && artifactKind(path);
    if (!kind || kind === 'zip') throw invalid('素材上传需要图片、视频、音频或 3D 附件');
    const args = ['assets', 'upload', path, '--kind', kind === 'model3d' ? 'model_3d' : kind, ...tail];
    return { args, timeoutMs: 60_000, summary: 'Galax 素材已上传' };
  }
  if (!assetId) throw invalid('素材下载需要素材 ID');
  const args = ['assets', 'download', '--output', join(dir, downloadFile), ...tail, '--', assetId];
  return { args, timeoutMs: 60_000, summary: 'Galax 素材已下载' };
}

export async function nameDownloadedAsset(dir, metadata) {
  const asset = metadata.asset ?? metadata;
  const name = asset.filename ?? asset.file_name ?? asset.name;
  const ext = typeof name === 'string' ? extname(name).toLowerCase() : '';
  const type = asset.content_type ?? asset.mime_type ?? asset.mime;
  const mime = typeof type === 'string' ? type.split(';')[0].trim().toLowerCase() : undefined;
  const suffix = artifactMime('asset' + ext) ? ext.slice(1)
    : extensions.find(extension => mime && mime !== 'application/octet-stream' && artifactMime('asset.' + extension) === mime);
  if (!suffix) return downloadFile;
  const target = 'asset.' + suffix;
  await rename(join(dir, downloadFile), join(dir, target));
  return target;
}
