import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { ControlError } from './security.mjs';

const jobPattern = /^ga_[A-Za-z0-9-]{8,64}$/;
const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'],
]);
const credentialNames = ['GALA_UID', 'GALA_MCP_TOKEN'];
const stderrLimit = 2048;
const galaxSecrets = () => [...credentialNames, ...credentialNames.map(name => process.env[name]).filter(Boolean)];
export const imageMime = name => imageTypes.get(extname(name).toLowerCase());
const artifactTypes = new Map([
  ...imageTypes, ['.mp4', 'video/mp4'], ['.webm', 'video/webm'],
  ['.mp3', 'audio/mpeg'], ['.wav', 'audio/wav'], ['.ogg', 'audio/ogg'], ['.m4a', 'audio/mp4'],
  ['.zip', 'application/zip'], ['.glb', 'model/gltf-binary'], ['.gltf', 'model/gltf+json'],
  ['.fbx', 'application/octet-stream'], ['.obj', 'model/obj'], ['.stl', 'model/stl'],
]);
export const artifactMime = name => artifactTypes.get(extname(name).toLowerCase());
export function artifactKind(name) {
  const mime = artifactMime(name);
  if (!mime) return;
  if (mime === 'application/zip') return 'zip';
  if (mime.startsWith('model/') || mime === 'application/octet-stream') return 'model3d';
  return mime.split('/')[0];
}

export function parseVideoRange(header, size) {
  if (typeof header !== 'string' || header.length > 64 || header.includes(',')) return null;
  const match = /^bytes=(\d+)-(\d*)$/.exec(header);
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || end >= size) return false;
  return { start, end };
}

export const galaxConfigured = () => credentialNames.every(name => Boolean(process.env[name]));

export function redactGalax(value, secrets = galaxSecrets()) {
  const escaped = secrets.toSorted((a, b) => b.length - a.length).map(RegExp.escape);
  return String(value).replace(new RegExp(escaped.join('|'), 'g'), '***');
}

export const galaxDraftIdPattern = /^[A-Za-z0-9_-]{6,128}$/;
export const galaxModelPattern = /^[a-z0-9._-]{1,64}$/i;
export const galaxAssetIdPattern = /^[A-Za-z0-9_-]{6,64}$/;
export const galaxIntents = Object.freeze({
  image: Object.freeze(['generate', 'multiview-generate', 'multiview-edit', 'layer-decompose', 'enhance']),
  video: Object.freeze(['generate', 'enhance']),
  audio: Object.freeze(['generate']),
  model_3d: Object.freeze(['generate', 'operation']),
  assets: Object.freeze(['upload', 'download']),
});
export const galaxAudioModes = Object.freeze(['text_to_audio', 'reference_to_audio', 'audio_separation', 'video_dubbing']);
export const galaxExportFormats = Object.freeze(['glb', 'fbx', 'obj']);
export const galaxOperations = Object.freeze(['retopo', 'convert', 'rig']);

const invalidPath = () => new ControlError(400, 'INVALID_GALAX_PATH', 'Galax 产物路径无效');
function within(parent, child) {
  const rel = relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export async function resolveGalaxJob(dataRoot, jobId) {
  if (typeof jobId !== 'string' || !jobPattern.test(jobId)) throw invalidPath();
  try {
    const root = await realpath(dataRoot);
    const parent = await realpath(join(root, 'galax'));
    const dir = await realpath(resolve(parent, jobId));
    if (!within(root, parent) || !within(parent, dir) || !(await stat(dir)).isDirectory()) throw invalidPath();
    return dir;
  } catch { throw invalidPath(); }
}

export async function resolveArtifact(dataRoot, jobId, filename) {
  if (typeof filename !== 'string' || !namePattern.test(filename) || filename.includes('..')) throw invalidPath();
  const dir = await resolveGalaxJob(dataRoot, jobId);
  try {
    const file = await realpath(resolve(dir, filename));
    const info = await stat(file);
    if (!within(dir, file) || !info.isFile() || info.nlink !== 1) throw invalidPath();
    return file;
  } catch { throw invalidPath(); }
}

export function runArtCli(args, { spawnImpl = spawn, timeoutMs, firstLineMs, signal, onLine } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const secrets = galaxSecrets();
    // Retain enough bytes to recognize a credential that starts just before the output limit.
    const stderrCapture = stderrLimit + Math.max(...secrets.map(secret => Buffer.byteLength(secret)));
    const child = spawnImpl('art-cli', args, {
      shell: false, windowsHide: true, env: { ...process.env, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = Buffer.alloc(0);
    let finished = false;
    let escalation;
    const lines = onLine && createInterface({ input: child.stdout, crlfDelay: Infinity });
    const outputClosed = lines && new Promise(resolve => lines.once('close', resolve));
    const hardTimeout = setTimeout(() => stop('art-cli 运行超时', 'ART_CLI_TIMEOUT'), timeoutMs);
    const firstLine = firstLineMs && setTimeout(() => stop('art-cli 长时间无输出，请检查首次配置', 'ART_CLI_TIMEOUT'), firstLineMs);

    function settle(error, result) {
      if (finished) return;
      finished = true;
      clearTimeout(hardTimeout);
      clearTimeout(firstLine);
      signal?.removeEventListener('abort', abort);
      lines?.close();
      if (error) reject(error);
      else resolve(result);
    }
    function stop(message, code) {
      settle(Object.assign(new Error(message), { code }));
      // Windows has no POSIX process groups. Terminate the tree before the parent can disappear.
      if (process.platform === 'win32' && child.pid) {
        try {
          const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
          const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
            shell: false, windowsHide: true, stdio: 'ignore',
          });
          killer.on('error', () => child.kill('SIGTERM'));
          killer.unref();
        } catch { child.kill('SIGTERM'); }
      } else child.kill('SIGTERM');
      escalation = setTimeout(() => child.kill('SIGKILL'), 5000);
      escalation.unref();
    }
    function abort() { stop('已取消 Galax 任务'); }

    lines?.on('line', line => {
      clearTimeout(firstLine);
      if (!finished) onLine(line);
    });
    if (!lines) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        if (stdout.length < 1_048_576) stdout += chunk.slice(0, 1_048_576 - stdout.length);
      });
    }
    child.stderr.on('data', chunk => {
      if (stderr.length < stderrCapture) {
        stderr = Buffer.concat([stderr, Buffer.from(chunk).subarray(0, stderrCapture - stderr.length)]);
      }
    });
    child.once('error', error => settle(error));
    child.once('close', async code => {
      clearTimeout(escalation);
      await outputClosed;
      const safe = Buffer.from(redactGalax(stderr.toString('utf8'), secrets)).subarray(0, stderrLimit);
      settle(null, { code, stdout, stderr: new TextDecoder().decode(safe, { stream: true }).trim() });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

const money = record => ({
  limit: record.limit_cny === null ? null : finite(record.limit_cny), used: finite(record.used_cny),
  remain: record.remaining_cny === null ? null : finite(record.remaining_cny),
});
function finite(value) {
  if ((typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) || !Number.isFinite(Number(value))) {
    throw new Error('额度数据格式无效');
  }
  return Number(value);
}

const quotaCache = new WeakMap();
export async function fetchGalaxQuota({ refresh = false, spawnImpl = spawn, now = Date.now, timeoutMs = 5000 } = {}) {
  if (!galaxConfigured()) {
    quotaCache.delete(spawnImpl);
    return { status: 'unconfigured' };
  }
  const cached = quotaCache.get(spawnImpl);
  if (!refresh && cached && now() - cached.at < 60_000) return cached.result;
  const slot = { at: now(), result: readQuota() };
  quotaCache.set(spawnImpl, slot);
  const result = await slot.result;
  slot.at = now();
  return result;

  async function readQuota() {
    try {
      const result = await runArtCli(['quota', '--json', '--no-input'], { spawnImpl, timeoutMs });
      if (result.code !== 0) throw new Error(result.stderr || 'art-cli 额度查询失败');
      let response;
      try { response = JSON.parse(result.stdout); } catch { throw new Error('额度数据格式无效'); }
      const { ok, data } = response ?? {};
      if (!ok || !data) throw new Error('art-cli 额度查询失败');
      const { weekly, monthly, pending, rate } = data;
      return {
        status: 'ready', currency: 'CNY', week: money(weekly), month: money(monthly),
        concurrency: { used: finite(pending.used), limit: finite(pending.limit) },
        rateLimit: { used: finite(rate.used), limit: finite(rate.limit), windowSeconds: finite(rate.window_seconds) },
        fetchedAt: new Date(now()).toISOString(),
      };
    } catch (error) {
      return { status: 'error', message: redactGalax(error.message) };
    }
  }
}

export function validateGalaxOptions(options, inputError) {
  if (options === undefined) return;
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw inputError('Galax 选项无效');
  const { modality, mode = 'draft', model, draftJobId, resolution, audioMode, exportFormat, operation, assetId } = options;
  if (typeof modality !== 'string' || !Object.hasOwn(galaxIntents, modality)) throw inputError('Galax 模态无效');
  const { intent = modality === 'assets' ? undefined : 'generate' } = options;
  if (modality === 'video' && mode === 'upgrade' && draftJobId === undefined) {
    throw inputError('视频升级需要绑定草稿卡片，请点击草稿上的升 1080p/4K');
  }
  if (!galaxIntents[modality].includes(intent) || !['draft', 'upgrade'].includes(mode)
    || (mode === 'upgrade' && (!['image', 'video'].includes(modality) || intent !== 'generate'))
    || (audioMode !== undefined && (modality !== 'audio' || !galaxAudioModes.includes(audioMode)))
    || (exportFormat !== undefined && (modality !== 'model_3d' || !galaxExportFormats.includes(exportFormat)))
    || (operation !== undefined && (modality !== 'model_3d' || intent !== 'operation' || !galaxOperations.includes(operation)))
    || (assetId !== undefined && (typeof assetId !== 'string' || !galaxAssetIdPattern.test(assetId) || redactGalax(assetId) !== assetId))
    || (model !== undefined && (typeof model !== 'string' || !galaxModelPattern.test(model) || redactGalax(model) !== model))
    || (draftJobId !== undefined && (typeof draftJobId !== 'string' || !galaxDraftIdPattern.test(draftJobId) || redactGalax(draftJobId) !== draftJobId))
    || (resolution !== undefined && (modality !== 'video' || mode !== 'upgrade' || !draftJobId || !['1080p', '4K'].includes(resolution)))) {
    throw inputError('Galax 选项无效');
  }
  return { modality, mode, intent, model, draftJobId, resolution, audioMode, exportFormat, operation, assetId };
}

export function checkGalaxUpgrade(roomId, options, messages, galaxUpgrades, now, inputError) {
  if (options?.mode !== 'upgrade' || !options.draftJobId) return;
  if (!messages.some(message => message.galax?.remoteJobId === options.draftJobId
    && message.galax.modality === options.modality)) throw inputError('样片不在当前房间');
  const timestamp = now();
  for (const [key, expires] of galaxUpgrades) {
    if (expires <= timestamp) galaxUpgrades.delete(key);
  }
  const key = roomId + ':' + options.draftJobId;
  if (galaxUpgrades.has(key)) throw new ControlError(409, 'GALAX_UPGRADE_DUPLICATE', '该样片已提交升级，请稍后再试');
  return key;
}
