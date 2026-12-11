import { join } from 'node:path';
import { imageMime } from '../galax-core.mjs';
import { ControlError } from '../security.mjs';

const views = ['front', 'left', 'back', 'right'];
const missingImage = message => new ControlError(400, 'INVALID_GALAX_INPUT', message);

export function buildCommand({ prompt, dir, options, attachments = [] }) {
  const { intent = 'generate', model, mode, imageResolution = '2K' } = options;
  const images = attachments.filter(({ absPath }) => absPath && imageMime(absPath)).map(({ absPath }) => absPath);
  const tail = ['--wait', '--jsonl', '--no-input', ...(model ? ['--model', model] : [])];
  const output = ['--output-dir', dir];
  let args;
  let summary;
  switch (intent) {
    case 'generate':
      if (!prompt) throw missingImage('请输入 Galax 图片提示词');
      args = ['--prompt', prompt, ...output, '--wait', '--jsonl', '--no-input',
        ...images.flatMap(path => ['--reference', path]), ...(model ? ['--model', model] : [])];
      if (mode === 'upgrade') args.push('--resolution', imageResolution);
      summary = '图片已生成';
      break;
    case 'multiview-generate':
      if (!images.length) throw missingImage('四视图生成需要一张附件图片');
      args = ['--reference', images[0], ...output, ...tail];
      summary = '四视图已生成';
      break;
    case 'multiview-edit':
      if (images.length !== views.length) throw missingImage('四视图编辑需要按正面、左侧、背面、右侧上传四张图片');
      args = [...images.flatMap((path, index) => ['--reference', views[index] + '=' + path]), ...output, ...tail];
      if (prompt) args.push(...views.flatMap(view => ['--view-prompt', view + '=' + prompt]));
      summary = '四视图已编辑';
      break;
    case 'layer-decompose':
      if (!images.length) throw missingImage('拆图层需要一张附件图片');
      args = [images[0], '--output', join(dir, 'layers.zip'), ...tail];
      summary = '图层 ZIP 已生成';
      break;
    case 'enhance':
      if (!images.length) throw missingImage('图片增强需要一张附件图片');
      args = [images[0], ...output, ...tail];
      summary = '图片已增强';
      break;
  }
  return { args: ['image', intent, ...args], timeoutMs: 180_000, summary: 'Galax ' + summary };
}
