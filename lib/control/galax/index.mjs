import { artifactKind } from '../galax-core.mjs';
import { ControlError } from '../security.mjs';
import { buildCommand as image } from './image-ops.mjs';
import { buildCommand as audio } from './audio.mjs';
import { buildCommand as model3d } from './model3d.mjs';
import { buildCommand as assets } from './assets.mjs';

export { nameDownloadedAsset } from './assets.mjs';
export { buildReferenceUpload } from './model3d.mjs';

function video({ prompt, dir, options, attachments = [] }) {
  const { intent = 'generate', model, mode = 'draft', draftJobId, resolution, assetId } = options;
  const tail = ['--output-dir', dir, '--wait', '--jsonl', '--no-input'];
  const modelArgs = model ? ['--model', model] : [];
  const invalid = message => new ControlError(400, 'INVALID_GALAX_INPUT', message);
  if (intent === 'enhance') {
    const local = attachments.find(({ absPath }) => absPath && artifactKind(absPath) === 'video')?.absPath;
    const source = assetId ? 'asset:' + assetId : local;
    if (!source) throw invalid('视频增强需要视频附件或素材 ID');
    return { args: ['video', 'enhance', source, ...tail, ...modelArgs], timeoutMs: 600_000, summary: 'Galax 视频已增强' };
  }
  if (mode === 'upgrade' && !draftJobId) throw invalid('视频升级需要绑定草稿卡片，请点击草稿上的升 1080p/4K');
  if (!prompt) throw invalid('请输入 Galax 视频提示词');
  const args = ['video', 'generate', '--prompt', prompt, ...tail];
  if (attachments.length) args.push('--reference', 'first_frame=' + attachments[0].absPath);
  args.push(...modelArgs);
  if (mode === 'draft') args.push('--preview');
  else {
    args.push('--draft-job-id', draftJobId);
    if (resolution) args.push('--resolution', resolution);
  }
  return { args, timeoutMs: 600_000, summary: 'Galax 视频已生成' };
}

export const galaxCommands = Object.freeze({ image, video, audio, model_3d: model3d, assets });
