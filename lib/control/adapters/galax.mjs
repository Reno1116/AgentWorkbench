import { randomUUID } from 'node:crypto';
import { mkdir, readdir, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { galaxConfigured, galaxDraftIdPattern, galaxModelPattern, mediaMime, redactGalax, resolveArtifact, resolveGalaxJob, runArtCli } from '../galax-core.mjs';

const missingDetail = '未安装 art-cli';
const credentialsDetail = '未认证：请先运行配置助手登录或配置 GALA_UID / GALA_MCP_TOKEN';
const preferenceDetail = '请先运行 art-cli 偏好设置并选择默认图片模型，或在工作台指定图片模型';
const errorEvent = message => ({ type: 'error', code: 'GALAX_ERROR', message: redactGalax(message) });
const parse = line => { try { return JSON.parse(line); } catch { return null; } };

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
      const { modality = 'image', mode = 'draft', model = req.model, draftJobId, resolution } = req.galaxOptions ?? {};
      if (modality === 'video' && mode === 'upgrade' && !draftJobId) {
        yield errorEvent('视频升级需要绑定草稿卡片，请点击草稿上的升 1080p/4K');
        return;
      }
      if (!prompt) { yield errorEvent('请输入 Galax 图片提示词'); return; }
      try {
        const { signal } = req;
        if ((await version(signal)).code !== 0) { yield errorEvent('art-cli 无法启动'); return; }
        if (!galaxConfigured()) { yield errorEvent(credentialsDetail); return; }

        const started = Date.now();
        const jobId = 'ga_' + randomUUID();
        const root = await realpath(dataRoot);
        const base = join(root, 'galax');
        await mkdir(base, { recursive: true });
        if (await realpath(base) !== base) throw new Error('Galax 产物目录无效');
        await mkdir(join(base, jobId));
        const dir = await resolveGalaxJob(root, jobId);
        const args = [modality, 'generate', '--prompt', prompt, '--output-dir', dir, '--wait', '--jsonl', '--no-input'];
        if (modality === 'image') {
          for (const { absPath } of req.attachments ?? []) args.push('--reference', absPath);
        } else if (modality === 'video' && req.attachments?.length) {
          args.push('--reference', 'first_frame=' + req.attachments[0].absPath);
        }
        if (model) args.push('--model', model);
        if (modality === 'video' && mode === 'draft') args.push('--preview');
        if (modality === 'video' && mode === 'upgrade') {
          args.push('--draft-job-id', draftJobId);
          if (resolution) args.push('--resolution', resolution);
        }
        if (modality === 'image' && mode === 'upgrade') args.push('--resolution', req.resolution ?? '2K');

        const events = [];
        let notify;
        let result;
        let final;
        let failure;
        let settled = false;
        const wake = () => notify?.();
        const generationTimeout = timeoutMs ?? (modality === 'video' ? 600_000 : 180_000);
        const running = run(args, { signal, timeoutMs: generationTimeout, firstLineMs, onLine(line) {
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
        } }).then(value => { result = value; }, error => { failure = error; })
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
        if (result.code !== 0 || !final?.ok) {
          const code = final?.error?.code;
          const detail = ['model_required', 'preferences_required'].includes(code) ? preferenceDetail
            : result.stderr || final?.error?.message || 'art-cli 未返回成功结果';
          yield errorEvent(typeof detail === 'string' ? detail : 'art-cli 图片生成失败');
          return;
        }
        signal?.throwIfAborted();
        const metadata = final.data ?? final;
        const id = metadata.remoteJobId ?? metadata.job_id ?? metadata.jobId ?? metadata.job?.id ?? metadata.id;
        const remoteJobId = typeof id === 'string' && galaxDraftIdPattern.test(id) && redactGalax(id) === id ? id : null;
        const isDraft = mode === 'draft';
        const canUpgrade = modality === 'video' && isDraft && remoteJobId !== null;
        const downloads = Array.isArray(metadata.downloads) ? metadata.downloads : [];
        const names = await readdir(dir);
        const preferred = downloads.map(file => typeof file?.path === 'string' ? basename(file.path) : undefined)
          .filter(name => names.includes(name));
        const artifacts = [];
        for (const filename of new Set([...preferred, ...names])) {
          const mime = mediaMime(filename);
          if (!mime || redactGalax(filename) !== filename) continue;
          try {
            const path = await resolveArtifact(root, jobId, filename);
            artifacts.push({ filename, mime, bytes: (await stat(path)).size,
              url: '/api/control/galax/artifacts/' + jobId + '/' + encodeURIComponent(filename) });
          } catch { /* Ignore files that cannot be served safely. */ }
        }
        if (!artifacts.length) { yield errorEvent('Galax 未找到可预览的落盘产物'); return; }
        const reportedModel = metadata.model ?? metadata.job?.model;
        const resultModel = (typeof reportedModel === 'string' ? reportedModel : reportedModel?.id ?? reportedModel?.key) || model;
        const modelKey = [model, metadata.model?.key, metadata.model?.id, metadata.job?.model?.key].find(key =>
          typeof key === 'string' && galaxModelPattern.test(key) && redactGalax(key) === key);
        yield { type: 'done', text: modality === 'video' ? 'Galax 视频已生成' : 'Galax 图片已生成', galax: {
          jobId, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started,
          model: typeof resultModel === 'string' && resultModel ? redactGalax(resultModel) : '默认模型', modelKey: modelKey ?? null,
          modality, mode, isDraft, canUpgrade, remoteJobId, artifacts,
        } };
      } catch (error) {
        yield errorEvent(error.code === 'ENOENT' ? missingDetail : req.signal?.aborted ? '已取消 Galax 任务' : error.message);
      }
    },
  };
}
