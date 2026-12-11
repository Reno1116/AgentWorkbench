import { artifactKind } from '../galax-core.mjs';
import { ControlError } from '../security.mjs';

const roles = {
  reference_to_audio: ['reference_audio', 'audio'],
  audio_separation: ['separate_audio', 'audio'],
  video_dubbing: ['dubbing_video', 'video'],
};
const invalid = message => new ControlError(400, 'INVALID_GALAX_INPUT', message);

export function buildCommand({ prompt, dir, options, attachments = [] }) {
  const { audioMode, assetId, model = audioMode ? 'doubao-seed-audio-1-5-261128' : undefined } = options;
  const [role, kind] = roles[audioMode] ?? [];
  const local = attachments.find(({ absPath }) => absPath && (!kind || artifactKind(absPath) === kind))?.absPath;
  if (role && !local && !assetId) {
    throw invalid(kind === 'video' ? '视频翻配需要视频附件或素材 ID' : '此音频模式需要音频附件或素材 ID');
  }
  if (!prompt && (!role || audioMode === 'reference_to_audio')) throw invalid('请输入 Galax 音频提示词');
  const dubbing = audioMode === 'video_dubbing';
  const args = ['audio', 'generate', ...(prompt && !dubbing ? ['--prompt', prompt] : []),
    '--output-dir', dir, '--wait', '--jsonl', '--no-input'];
  if (model) args.push('--model', model);
  if (audioMode) args.push('--mode', audioMode);
  if (assetId && role) args.push('--reference-asset', role + '=' + assetId);
  else if (local) args.push('--reference', role ? role + '=' + local : local);
  if (dubbing) args.push('--param', 'dubbing_config={"target_language":"en"}');
  return { args, timeoutMs: 240_000, summary: 'Galax 音频已生成' };
}
