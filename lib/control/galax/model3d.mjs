import { imageMime } from '../galax-core.mjs';
import { ControlError } from '../security.mjs';
import { buildCommand as buildAssetCommand } from './assets.mjs';

const operations = new Map([
  ['retopo', ['retopology', 'tripo-retopology-v3.0']],
  ['convert', ['convert', 'tripo-convert']],
  ['rig', ['rig', 'tripo-rig-v3.0']],
]);
const invalid = message => new ControlError(400, 'INVALID_GALAX_INPUT', message);
const referenceImage = (attachments = []) => attachments.find(({ absPath }) => absPath && imageMime(absPath));

export function buildReferenceUpload({ dir, options, attachments }) {
  if (options.intent === 'operation' || options.assetId) return;
  const image = referenceImage(attachments);
  if (image) return buildAssetCommand({ dir, options: { intent: 'upload' }, attachments: [image] });
}

export function buildCommand({ prompt, dir, options, attachments = [] }) {
  const { intent = 'generate', operation, assetId, exportFormat } = options;
  const tail = ['--output-dir', dir, '--wait', '--jsonl', '--no-input'];
  if (intent === 'operation') {
    const selected = operations.get(operation);
    if (!selected || !assetId) throw invalid('3D 后处理需要选择操作并提供素材 ID');
    const [cliOperation, defaultModel] = selected;
    const args = ['3d', 'operation', '--operation', cliOperation, '--asset-id', assetId, ...tail,
      '--model', options.model ?? defaultModel];
    if (operation === 'convert' && exportFormat) args.push('--param', 'format=' + exportFormat.toUpperCase());
    return { args, timeoutMs: 600_000, summary: 'Galax 3D 后处理已完成' };
  }
  const image = referenceImage(attachments);
  if (!prompt && !image && !assetId) throw invalid('3D 生成需要提示词、参考图或素材 ID');
  const args = ['3d', 'generate', '--mode', image || assetId ? 'image_to_model' : 'text_to_model',
    ...(prompt ? ['--prompt', prompt] : []), ...tail];
  if (options.model) args.push('--model', options.model);
  if (exportFormat) args.push('--param', 'export_format=' + exportFormat.toUpperCase());
  if (assetId) args.push('--asset-id', assetId);
  return { args, timeoutMs: 600_000, summary: 'Galax 3D 模型已生成' };
}
