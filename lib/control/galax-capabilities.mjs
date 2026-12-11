import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { galaxAudioModes, galaxExportFormats, galaxIntents, galaxModelPattern, galaxOperations, redactGalax, runArtCli } from './galax-core.mjs';

const tabs = [
  ['image', '图片'], ['video', '视频'], ['audio', '音频'], ['model_3d', '3D'], ['assets', '素材'],
];
const attachments = (kind, min, max) => ({ key: 'attachments', kind, min, max });
const assetId = required => ({ key: 'assetId', type: 'text', required });
const select = (key, options, required = false) => ({ key, type: 'select', options, required });
const fieldsByIntent = {
  image: {
    generate: [select('mode', ['draft', 'upgrade']), attachments('image', 0, 4)],
    'multiview-generate': [attachments('image', 1, 1)],
    'multiview-edit': [{ ...attachments('image', 4, 4), roles: ['front', 'left', 'back', 'right'] }],
    'layer-decompose': [attachments('image', 1, 1)],
    enhance: [attachments('image', 1, 1)],
  },
  video: {
    generate: [select('mode', ['draft', 'upgrade']), attachments('image', 0, 1),
      { key: 'draftJobId', type: 'text', requiredWhen: { mode: 'upgrade' } },
      { ...select('resolution', ['1080p', '4K']), visibleWhen: { mode: 'upgrade' } }],
    enhance: [{ ...assetId(false), requiredWithout: 'attachments' }, attachments('video', 0, 1)],
  },
  audio: {
    generate: [select('audioMode', galaxAudioModes),
      { ...assetId(false), requiredWithout: 'attachments', visibleWhen: { audioMode: galaxAudioModes.slice(1) } },
      { ...attachments('audio', 0, 1), visibleWhen: { audioMode: galaxAudioModes.slice(1, 3) } },
      { ...attachments('video', 0, 1), visibleWhen: { audioMode: 'video_dubbing' } }],
  },
  model_3d: {
    generate: [select('exportFormat', galaxExportFormats), attachments('image', 0, 1), assetId(false)],
    operation: [select('operation', galaxOperations, true), assetId(true),
      { ...select('exportFormat', galaxExportFormats), visibleWhen: { operation: 'convert' } }],
  },
  assets: {
    upload: [attachments(['image', 'video', 'audio', 'model3d'], 1, 1)],
    download: [assetId(true)],
  },
};
const day = 24 * 60 * 60_000;
const retryDelay = 10 * 60_000;
const safeText = value => typeof value === 'string' ? redactGalax(value) : '';

function groupModels(response) {
  const data = response?.data ?? response;
  const rows = data?.models ?? data;
  if (response?.ok === false || !Array.isArray(rows)) throw new Error('Invalid catalog');
  return tabs.map(([key, label]) => {
    const models = rows.filter(row => row?.modality === key && typeof row.key === 'string'
      && galaxModelPattern.test(row.key) && safeText(row.key) === row.key).map(row => ({
      key: row.key, displayName: safeText(row.display_name) || row.key, provider: safeText(row.provider),
      operations: Array.isArray(row.capabilities?.operations) ? row.capabilities.operations.filter(op => typeof op === 'string').map(safeText) : [],
      modes: Array.isArray(row.modes) ? row.modes.filter(mode => typeof mode?.mode_key === 'string')
        .map(mode => ({ key: safeText(mode.mode_key), displayName: safeText(mode.display_name) || safeText(mode.mode_key) })) : [],
    })).sort((a, b) => a.key.localeCompare(b.key));
    const defaultModel = models.find(model => model.operations.includes('generate')) ?? models[0];
    return { key, label, enabled: true, defaultModel: defaultModel?.key ?? null, models,
      intents: galaxIntents[key], fieldsByIntent: fieldsByIntent[key],
      ...(key === 'audio' && { defaultsByMode: { video_dubbing: { targetLanguage: 'en' } } }) };
  });
}

export function createGalaxCapabilities({ dataRoot, spawnImpl, now = Date.now } = {}) {
  const cacheDir = join(dataRoot, 'cache');
  let cached;
  let pending;

  async function readCache(key, ttl) {
    const usable = value => {
      const age = now() - Date.parse(value?.cachedAt);
      return age >= 0 && age < ttl && Array.isArray(value.tabs)
        && (value.degraded || (value.tabs.length === tabs.length && value.tabs.every(tab => tab?.enabled && tab.fieldsByIntent)));
    };
    if (cached?.key === key && usable(cached.value)) return cached.value;
    try {
      const value = JSON.parse(await readFile(cachePath(key), 'utf8'));
      if (usable(value)) return value;
    } catch { /* An unreadable cache is a miss. */ }
  }

  function cachePath(key) { return join(cacheDir, 'galax-models-' + key + '.json'); }

  async function save(key, value) {
    cached = { key, value };
    const temporary = cachePath(key) + '.' + randomUUID() + '.tmp';
    try {
      await mkdir(cacheDir, { recursive: true });
      await writeFile(temporary, JSON.stringify(value), { flag: 'wx' });
      await rename(temporary, cachePath(key));
    } catch { await unlink(temporary).catch(() => {}); }
    return value;
  }

  async function load(refresh) {
    if (!refresh) {
      const degraded = await readCache('unknown', retryDelay);
      if (degraded) return degraded;
    }
    try {
      const version = await runArtCli(['--version'], { spawnImpl, timeoutMs: 8000 });
      if (version.code !== 0 || !version.stdout.trim()) throw new Error('Version unavailable');
      const key = createHash('sha256').update(version.stdout.trim()).digest('hex');
      const artCliVersion = safeText(version.stdout.trim());
      if (!refresh) {
        const hit = await readCache(key, day);
        if (hit) { cached = { key, value: hit }; return hit; }
      }
      const result = await runArtCli(['models', 'list', '--json', '--no-input'], { spawnImpl, timeoutMs: 20_000 });
      if (result.code !== 0) throw new Error('Catalog unavailable');
      const grouped = groupModels(JSON.parse(result.stdout));
      // A successful refresh supersedes a previous degraded entry on disk.
      await unlink(cachePath('unknown')).catch(() => {});
      return await save(key, { ok: true, artCliVersion, cachedAt: new Date(now()).toISOString(), degraded: false, tabs: grouped });
    } catch {
      return save('unknown', { ok: false, artCliVersion: null, cachedAt: new Date(now()).toISOString(), degraded: true, tabs: [] });
    }
  }

  return async (refresh = false) => {
    if (pending && !refresh) return pending;
    while (pending) await pending;
    const request = load(refresh);
    pending = request;
    try { return await request; }
    finally { if (pending === request) pending = undefined; }
  };
}
