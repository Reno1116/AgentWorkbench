import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { galaxModelPattern, redactGalax, runArtCli } from './galax-core.mjs';

const tabs = [
  ['image', '图片', true], ['video', '视频', true], ['audio', '音频', false],
  ['model_3d', '3D', false], ['assets', '素材', false],
];
const day = 24 * 60 * 60_000;
const retryDelay = 10 * 60_000;
const safeText = value => typeof value === 'string' ? redactGalax(value) : '';

function groupModels(response) {
  const data = response?.data ?? response;
  const rows = data?.models ?? data;
  if (response?.ok === false || !Array.isArray(rows)) throw new Error('Invalid catalog');
  return tabs.map(([key, label, enabled]) => {
    const models = rows.filter(row => row?.modality === key && typeof row.key === 'string'
      && galaxModelPattern.test(row.key) && safeText(row.key) === row.key).map(row => ({
      key: row.key, displayName: safeText(row.display_name) || row.key, provider: safeText(row.provider),
      operations: Array.isArray(row.capabilities?.operations) ? row.capabilities.operations.filter(op => typeof op === 'string').map(safeText) : [],
      modes: Array.isArray(row.modes) ? row.modes.filter(mode => typeof mode?.mode_key === 'string')
        .map(mode => ({ key: safeText(mode.mode_key), displayName: safeText(mode.display_name) || safeText(mode.mode_key) })) : [],
    })).sort((a, b) => a.key.localeCompare(b.key));
    const defaultModel = models.find(model => model.operations.includes('generate')) ?? models[0];
    return { key, label, enabled, defaultModel: defaultModel?.key ?? null, models, intents: enabled ? ['draft', 'upgrade'] : [] };
  });
}

export function createGalaxCapabilities({ dataRoot, spawnImpl, now = Date.now } = {}) {
  const cacheDir = join(dataRoot, 'cache');
  let cached;
  let pending;

  async function readCache(key, ttl) {
    const usable = value => {
      const age = now() - Date.parse(value?.cachedAt);
      return age >= 0 && age < ttl && Array.isArray(value.tabs);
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
