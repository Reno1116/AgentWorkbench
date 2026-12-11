import { randomUUID } from 'node:crypto';
import { mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { artifactKind, artifactMime, galaxAssetIdPattern, galaxConfigured, galaxDraftIdPattern, galaxModelPattern, redactGalax, resolveArtifact, resolveGalaxJob, runArtCli, validateGalaxOptions } from '../galax-core.mjs';
import { buildReferenceUpload, galaxCommands, nameDownloadedAsset } from '../galax/index.mjs';
import { ControlError } from '../security.mjs';

const missingDetail = '未安装 art-cli';
const credentialsDetail = '未认证：请先运行配置助手登录或配置 GALA_UID / GALA_MCP_TOKEN';
const preferenceDetail = '请先运行 art-cli 偏好设置选择默认模型，或在工作台指定模型';
const errorEvent = (message, statusCode) => ({
  type: 'error', code: 'GALAX_ERROR', message: redactGalax(message), ...(statusCode && { statusCode }),
});
const parse = line => { try { return JSON.parse(line); } catch { return null; } };
function readAssetId(metadata) {
  const id = metadata.asset_id ?? metadata.asset?.asset_id ?? metadata.asset?.id ?? metadata.id;
  return typeof id === 'string' && galaxAssetIdPattern.test(id) && redactGalax(id) === id ? id : null;
}

export function galax({ dataRoot, spawnImpl, timeoutMs, firstLineMs = 30_000, probeCacheMs = 30_000, now = Date.now } = {}) {
  const run = (args, options) => runArtCli(args, { spawnImpl, ...options });
  const version = signal => run(['--version'], { timeoutMs: 8000, signal });
  let cachedProbe;
  async function check(configured) {
    try {
      const result = await version();
      if (result.code !== 0) return { status: 'offline', detail: result.stderr || '无法读取 art-cli 版本' };
      if (!configured) return { status: 'offline', detail: credentialsDetail };
      const doctor = await run(['doctor', '--json', '--no-input'], { timeoutMs: 8000 });
      const report = parse(doctor.stdout);
      if (doctor.code !== 0 || !report?.ok || !report.data?.ready) {
        return { status: 'offline', detail: doctor.stderr || 'art-cli 配置检查未通过' };
      }
      return { status: 'ready', version: redactGalax(result.stdout.trim()), detail: 'art-cli 已就绪' };
    } catch (error) {
      return error.code === 'ENOENT' ? { status: 'missing', detail: missingDetail }
        : { status: 'offline', detail: redactGalax(error.message) };
    }
  }
  return {
    probe() {
      const configured = galaxConfigured();
      if (probeCacheMs <= 0) return check(configured);
      if (cachedProbe?.configured === configured && cachedProbe.expires > now()) return cachedProbe.result;
      const entry = { configured, expires: Infinity, result: check(configured) };
      cachedProbe = entry;
      return entry.result.finally(() => { entry.expires = now() + probeCacheMs; });
    },

    async *dispatch(req) {
      const prompt = (req.text ?? req.prompt ?? '').trim().replace(/^@galax(?=\s|$)/, '').trim();
      try {
        const { signal } = req;
        const options = validateGalaxOptions(req.galaxOptions ?? { modality: 'image' },
          message => new ControlError(400, 'INVALID_GALAX_INPUT', message));
        const { modality, mode, intent, model = req.model } = options;
        const started = Date.now();
        const jobId = 'ga_' + randomUUID();
        const root = dataRoot === undefined ? undefined : await realpath(dataRoot);
        const base = join(root ?? '.', 'galax');
        const dir = join(base, jobId);
        const input = { prompt, dir, attachments: req.attachments,
          options: { ...options, model, imageResolution: req.resolution } };
        const command = galaxCommands[modality](input);
        if ((await version(signal)).code !== 0) { yield errorEvent('art-cli 无法启动'); return; }
        if (!galaxConfigured()) { yield errorEvent(credentialsDetail); return; }
        if (!root) throw new Error('Galax 产物根目录未配置');

        await mkdir(base, { recursive: true });
        if (await realpath(base) !== base) throw new Error('Galax 产物目录无效');
        await mkdir(dir);
        if (await resolveGalaxJob(root, jobId) !== dir) throw new Error('Galax 产物目录无效');
        const upload = modality === 'model_3d' && buildReferenceUpload(input);
        if (upload) {
          const uploaded = await run(upload.args, { signal, timeoutMs: timeoutMs ?? upload.timeoutMs });
          const response = parse(uploaded.stdout);
          const assetId = uploaded.code === 0 && response?.ok && readAssetId(response.data ?? response);
          if (!assetId) {
            yield errorEvent(uploaded.stderr || response?.error?.message || '3D 参考图上传失败');
            return;
          }
          command.args.push('--asset-id', assetId);
        }

        const events = [];
        let notify;
        let result;
        let final;
        let failure;
        let settled = false;
        const wake = () => notify?.();
        const generationTimeout = timeoutMs ?? command.timeoutMs;
        const onLine = line => {
          const value = parse(line);
          if (!value || typeof value !== 'object') return;
          if (typeof value.ok === 'boolean') { final = value; return; }
          const type = value.type ?? value.event;
          const data = value.data ?? value;
          const delta = data.delta ?? (type === 'delta' ? data.text : undefined);
          const status = data.message ?? data.status ?? data.stage ?? (typeof type === 'string' ? type : undefined);
          if (typeof delta === 'string' && delta) events.push({ type: 'delta', text: redactGalax(delta) });
          else if (typeof status === 'string' && status) events.push({ type: 'status', detail: redactGalax(status) });
          wake();
        };
        const running = run(command.args, { signal, timeoutMs: generationTimeout,
          ...(modality !== 'assets' && { firstLineMs, onLine }),
        }).then(value => { result = value; }, error => { failure = error; })
          .finally(() => { settled = true; wake(); });
        while (!settled || events.length) {
          if (!events.length) await new Promise(resolve => { notify = resolve; });
          while (events.length) yield events.shift();
        }
        await running;
        if (failure?.code === 'ART_CLI_TIMEOUT') {
          yield errorEvent(failure.message + '，远端任务可能仍在执行');
          return;
        }
        if (failure) throw failure;
        if (modality === 'assets') final = parse(result.stdout);
        if (result.code !== 0 || !final?.ok) {
          const code = final?.error?.code;
          const detail = ['model_required', 'preferences_required'].includes(code) ? preferenceDetail
            : result.stderr || final?.error?.message || 'art-cli 未返回成功结果';
          yield errorEvent(typeof detail === 'string' ? detail : 'art-cli 任务失败');
          return;
        }
        signal?.throwIfAborted();
        const metadata = final.data ?? final;
        const id = metadata.remoteJobId ?? metadata.job_id ?? metadata.jobId ?? metadata.job?.id ?? metadata.id;
        const remoteJobId = typeof id === 'string' && galaxDraftIdPattern.test(id) && redactGalax(id) === id ? id : null;
        const isDraft = intent === 'generate' && ['image', 'video'].includes(modality) && mode === 'draft';
        const canUpgrade = modality === 'video' && isDraft && remoteJobId !== null;
        const uploading = modality === 'assets' && intent === 'upload';
        const remoteAssetId = uploading ? readAssetId(metadata) : null;
        if (uploading && !remoteAssetId) { yield errorEvent('art-cli 未返回有效素材 ID'); return; }
        const downloadedAsset = modality === 'assets' && intent === 'download'
          ? await nameDownloadedAsset(dir, metadata) : null;
        const downloads = Array.isArray(metadata.downloads) ? metadata.downloads : [];
        const names = await readdir(dir);
        const preferred = downloads.map(file => typeof file?.path === 'string' ? basename(file.path) : undefined)
          .filter(name => names.includes(name));
        const artifacts = [];
        for (const filename of new Set([...preferred, ...names])) {
          const mime = artifactMime(filename);
          if ((!mime && filename !== downloadedAsset) || redactGalax(filename) !== filename) continue;
          try {
            const path = await resolveArtifact(root, jobId, filename);
            const kind = artifactKind(filename);
            artifacts.push({ filename, mime: mime ?? 'application/octet-stream', ...(kind && { kind }), bytes: (await stat(path)).size,
              url: '/api/control/galax/artifacts/' + jobId + '/' + encodeURIComponent(filename) });
          } catch { /* Ignore files that cannot be served safely. */ }
        }
        if (!artifacts.length && !uploading) { yield errorEvent('Galax 未找到落盘产物'); return; }
        const reportedModel = metadata.model ?? metadata.job?.model;
        const resultModel = (typeof reportedModel === 'string' ? reportedModel : reportedModel?.id ?? reportedModel?.key) || model;
        const modelKey = [model, metadata.model?.key, metadata.model?.id, metadata.job?.model?.key].find(key =>
          typeof key === 'string' && galaxModelPattern.test(key) && redactGalax(key) === key);
        yield { type: 'done', text: command.summary + (uploading ? '，素材 ID ' + remoteAssetId : ''), galax: {
          jobId, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started,
          model: typeof resultModel === 'string' && resultModel ? redactGalax(resultModel) : '默认模型', modelKey: modelKey ?? null,
          modality, mode, intent, isDraft, canUpgrade, remoteJobId, artifacts, ...(uploading && { remoteAssetId }),
        } };
      } catch (error) {
        yield errorEvent(error.code === 'ENOENT' ? missingDetail : req.signal?.aborted ? '已取消 Galax 任务' : error.message,
          error.statusCode);
      }
    },
  };
}
