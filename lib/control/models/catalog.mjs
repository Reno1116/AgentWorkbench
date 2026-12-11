import { mkdirSync } from 'node:fs';
import { findOnPath } from '../adapters/gemini.mjs';
import { inWorker, runLocalProcess } from '../adapters/local-readonly.mjs';
import { ControlError, modelPattern, safePath } from '../security.mjs';
import { readControlFile, writeAtomic } from '../store.mjs';

const FILE = 'models-catalog.json';
const BUILTIN_PROVIDER_IDS = ['glm', 'deepseek', 'gala'];
const BROCO_WORKERS = new Map([['codex-me', 'codex'], ['claude-me', 'claude']]);
const GATEWAY_IDS = ['claude-gala', 'codex-gala'];
const REFRESHABLE_IDS = ['gemini', ...BROCO_WORKERS.keys(), ...GATEWAY_IDS];
export const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
export const codexEfforts = [...claudeEfforts, 'ultra'];
export const API_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const filterApiEfforts = list => API_EFFORTS.filter(effort => list.includes(effort));

export function effortsFor(member, model, provider) {
  const selected = model || provider?.model || '';
  if (selected && provider?.modelEfforts && Object.hasOwn(provider.modelEfforts, selected)) {
    return provider.modelEfforts[selected];
  }
  return member?.supportedEfforts ?? [];
}

const VALID_EFFORTS = new Set(codexEfforts);
const NON_CHAT_MODEL = /embed|rerank|tts|whisper|image|vision-ocr|moderation/i;
const STALE_AFTER = 600_000;
const REFRESH_INTERVAL = 2000;

function filterModels(models) {
  if (!Array.isArray(models)) return [];
  const valid = models.filter(id => typeof id === 'string' && modelPattern.test(id) && !NON_CHAT_MODEL.test(id));
  return [...new Set(valid)].sort().slice(0, 200);
}

function parseAgyModels(stdout) {
  const ids = stdout.split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !/^Fetching available models\b/i.test(line))
    .map(line => (line.includes('\t') ? line.split('\t', 1)[0].trim() : line.split(/\s+/, 1)[0]));
  return filterModels(ids);
}

function filterEfforts(efforts) {
  return Array.isArray(efforts) ? [...new Set(efforts.filter(value => VALID_EFFORTS.has(value)))] : [];
}

function readCache(dataRoot) {
  if (dataRoot) {
    try {
      const bytes = readControlFile(safePath(dataRoot, FILE));
      const document = bytes && JSON.parse(bytes.toString('utf8'));
      if (document?.schema === 1 && document.members && typeof document.members === 'object'
        && !Array.isArray(document.members)) return document.members;
    } catch {
      // A missing or damaged cache is recoverable by refreshing.
    }
  }
  return {};
}

export function cachedCliOptions(dataRoot) {
  const cache = readCache(dataRoot);
  return new Map([...BROCO_WORKERS.keys(), ...GATEWAY_IDS].map(id => [id, {
    models: filterModels(cache[id]?.models), efforts: filterEfforts(cache[id]?.efforts),
  }]));
}

export function createModelCatalog({ dataRoot, providers, registry, now = Date.now, execImpl, rosterFetchImpl = fetch }) {
  const listProviderIds = () => [...new Set([...BUILTIN_PROVIDER_IDS, ...(providers.listIds?.() ?? [])])];
  const lastAttempt = new Map();
  const pending = new Set();
  let gatewayPending;

  function saveRecords(records) {
    const file = safePath(dataRoot, FILE);
    const members = { ...readCache(dataRoot), ...records };
    writeAtomic(file, `${JSON.stringify({ schema: 1, members }, null, 2)}\n`);
  }

  function entry(source, models, efforts, fetchedAt, at) {
    const timestamp = typeof fetchedAt === 'string' && Number.isFinite(Date.parse(fetchedAt)) ? fetchedAt : null;
    return {
      models: filterModels(models),
      efforts: filterEfforts(efforts),
      source,
      fetchedAt: timestamp,
      stale: source !== 'preset' && (timestamp === null || at - Date.parse(timestamp) > STALE_AFTER),
    };
  }

  async function snapshot(membersMap = registry.catalog(), providerStates) {
    const providerIds = listProviderIds();
    const states = providerStates ?? Object.fromEntries(await Promise.all(
      providerIds.map(async id => [id, await providers.publicState(id)]),
    ));
    const cache = readCache(dataRoot);
    const at = now();
    let updatedAt = null;
    const ids = new Set([...membersMap.keys(), ...REFRESHABLE_IDS, ...providerIds]);
    const members = Object.fromEntries([...ids].map(id => {
      const member = membersMap.get(id);
      let result;
      if (providerIds.includes(id)) {
        const state = states[id];
        result = entry('provider', state?.models, [], state?.modelsFetchedAt, at);
      } else if (id === 'gemini') {
        const gemini = cache.gemini;
        result = entry('agy', gemini?.models, gemini?.efforts ?? member?.supportedEfforts, gemini?.fetchedAt, at);
      } else if (BROCO_WORKERS.has(id) || GATEWAY_IDS.includes(id)) {
        const record = cache[id];
        result = entry(BROCO_WORKERS.has(id) ? 'broco' : 'gateway', record?.models, record?.efforts, record?.fetchedAt, at);
      } else {
        result = entry('preset', member.supportedModels, member.supportedEfforts, null, at);
      }
      if (result.fetchedAt && (updatedAt === null || Date.parse(result.fetchedAt) > Date.parse(updatedAt))) {
        updatedAt = result.fetchedAt;
      }
      return [id, result];
    }));
    return { updatedAt, members };
  }

  async function refreshGemini() {
    if (inWorker()) throw new ControlError(503, 'CATALOG_UNAVAILABLE', '当前由工人进程托管，无法刷新模型列表');
    const unavailable = () => new ControlError(503, 'CATALOG_UNAVAILABLE', '未能获取 Gemini 模型列表');
    try {
      const command = execImpl ? 'agy' : findOnPath('agy');
      if (!command) throw unavailable();
      mkdirSync(dataRoot, { recursive: true });
      const { stdout, failure } = await (execImpl ?? runLocalProcess)(
        { command, args: ['models'] }, { project: dataRoot, timeoutMs: 20_000, captureStderr: true },
      );
      const models = failure ? [] : parseAgyModels(stdout);
      if (!models.length) throw unavailable();
      const at = now();
      const fetchedAt = new Date(at).toISOString();
      const efforts = registry.catalog().get('gemini')?.supportedEfforts ?? [];
      const record = { models, efforts, fetchedAt, source: 'agy' };
      saveRecords({ gemini: record });
      return { entry: entry('agy', models, efforts, fetchedAt, at), fetchedCount: models.length, modelsUpdatedAt: fetchedAt };
    } catch {
      throw unavailable();
    }
  }

  async function refreshBroco(id) {
    let models;
    let efforts;
    try {
      const response = await rosterFetchImpl('http://127.0.0.1:4517/api/roster/global', {
        redirect: 'error', signal: AbortSignal.timeout(5000),
      });
      if (response.ok) {
        const { workers } = await response.json();
        const worker = Array.isArray(workers) && workers.find(worker => worker?.id === BROCO_WORKERS.get(id));
        models = filterModels(Array.isArray(worker?.models) ? worker.models.map(model => model?.id) : []);
        efforts = filterEfforts(worker?.efforts);
      }
    } catch {
      // Connection, timeout and invalid responses all leave the cache intact.
    }
    if (!models?.length) throw new ControlError(503, 'CATALOG_UNAVAILABLE', '无法从本机 broco 获取模型列表');
    const fetchedAt = new Date(now()).toISOString();
    const record = { models, efforts, fetchedAt, source: 'broco' };
    saveRecords({ [id]: record });
    return { entry: entry(record.source, models, efforts, fetchedAt, now()), fetchedCount: models.length, modelsUpdatedAt: fetchedAt };
  }

  async function fetchGateway() {
    const result = await providers.fetchModels('gala');
    const { modelsFetchedAt: fetchedAt } = result.provider;
    const models = filterModels(result.provider.models);
    const derived = {
      'claude-gala': {
        models: models.filter(id => id.startsWith('claude-') || ['opus', 'sonnet', 'haiku', 'fable'].includes(id)),
        efforts: claudeEfforts, fetchedAt, source: 'gateway',
      },
      'codex-gala': {
        models: models.filter(id => id.startsWith('gpt-')),
        efforts: codexEfforts, fetchedAt, source: 'gateway',
      },
    };
    saveRecords(derived);
    return { ...result, derived };
  }

  async function refresh(id, { legacy = false } = {}) {
    if (!REFRESHABLE_IDS.includes(id) && !listProviderIds().includes(id)) throw new ControlError(404, 'CATALOG_UNKNOWN', '该成员不支持刷新模型列表');
    const started = now();
    if (pending.has(id) || started - (lastAttempt.get(id) ?? -Infinity) < REFRESH_INTERVAL) {
      const error = new ControlError(429, 'PROVIDER_RATE_LIMIT', '刷新过于频繁，请稍后再试');
      error.retryAfter = 2;
      throw error;
    }
    pending.add(id);
    let countAttempt = true;
    try {
      if (id === 'gemini') return await refreshGemini();
      if (BROCO_WORKERS.has(id)) return await refreshBroco(id);
      const isGateway = GATEWAY_IDS.includes(id);
      const { provider, fetchedCount, derived } = id === 'gala' || isGateway
        ? await (gatewayPending ??= fetchGateway().finally(() => { gatewayPending = undefined; }))
        : await providers.fetchModels(id);
      if (isGateway) {
        const record = derived[id];
        return {
          entry: entry(record.source, record.models, record.efforts, record.fetchedAt, now()),
          fetchedCount: record.models.length, modelsUpdatedAt: record.fetchedAt,
        };
      }
      const result = entry('provider', provider.models, [], provider.modelsFetchedAt, now());
      return { entry: result, fetchedCount, modelsUpdatedAt: result.fetchedAt, provider };
    } catch (error) {
      // The compatibility route allows an immediate retry after the first key is saved.
      if (legacy && error?.code === 'PROVIDER_UNCONFIGURED') countAttempt = false;
      if (error?.code === 'PROVIDER_RATE_LIMIT') error.retryAfter = 2;
      throw error;
    } finally {
      if (countAttempt) lastAttempt.set(id, started);
      pending.delete(id);
    }
  }

  return { snapshot, refresh, listProviderIds };
}
