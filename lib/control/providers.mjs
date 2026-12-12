import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { ControlError, GATEWAY_ORIGIN, memberIdPattern, modelPattern, providerBaseUrl, providerLookup, safePath } from './security.mjs';
import { API_EFFORTS, filterApiEfforts } from './models/catalog.mjs';
import { readControlFile, writeAtomic } from './store.mjs';

export const PROVIDER_SPECS = Object.freeze({
  glm: Object.freeze({ label: 'GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', defaultModel: '', origin: 'public' }),
  deepseek: Object.freeze({ label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', defaultModel: '', origin: 'public' }),
  gala: Object.freeze({ label: 'Gala 网关', baseUrl: GATEWAY_ORIGIN, defaultModel: '', origin: 'company' }),
});
const gatewayHost = new URL(GATEWAY_ORIGIN).hostname;
const nonChatModel = /embed|rerank|tts|whisper|image|vision-ocr|moderation/i;
const invalidInput = message => new ControlError(400, 'INVALID_INPUT', message);
const unavailableStorage = label => new ControlError(503, 'PROVIDER_STORAGE', `本机${label ? ` ${label} ` : ''}凭据存储暂不可用`);
const unconfigured = () => new ControlError(400, 'PROVIDER_UNCONFIGURED', '请先保存 API Key');
const validModel = value => typeof value === 'string' && modelPattern.test(value);
const validTime = value => value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value);

function validKey(key) {
  return typeof key === 'string' && key.length > 0 && key.length <= 512 && !/\p{Cc}/u.test(key);
}

function dpapi(method, bytes) {
  if (process.platform !== 'win32') throw unavailableStorage();
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())
    $result = [System.Security.Cryptography.ProtectedData]::${method}($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($result))
  `;
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal: AbortSignal.timeout(10_000),
    });
    let encoded = '';
    child.stdout.setEncoding('ascii').on('data', chunk => { encoded += chunk; });
    child.on('error', () => reject(unavailableStorage()));
    child.stdin.on('error', () => reject(unavailableStorage()));
    child.on('close', code => {
      if (code !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return reject(unavailableStorage());
      return resolve(Buffer.from(encoded, 'base64'));
    });
    child.stdin.end(bytes.toString('base64'), 'ascii');
  });
}

function fileSecrets(secretDir, cipher) {
  const location = id => {
    const directory = secretDir ?? (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'AgentDialogue', 'providers'));
    return directory ? safePath(resolve(directory), `${id}.key`) : undefined;
  };
  return {
    read(id) {
      const file = location(id);
      return file ? readControlFile(file) : undefined;
    },
    write(id, bytes) {
      const file = location(id);
      if (!file) throw unavailableStorage();
      if (bytes) writeAtomic(file, bytes);
      else rmSync(file, { force: true });
    },
    remove(id) {
      const file = location(id);
      if (file) rmSync(file, { force: true });
    },
    encrypt: bytes => cipher ? cipher.encrypt(bytes) : dpapi('Protect', bytes),
    decrypt: bytes => cipher ? cipher.decrypt(bytes) : dpapi('Unprotect', bytes),
  };
}

const scope = ({ baseUrl, channelEpoch }) => createHash('sha256').update(JSON.stringify([baseUrl, channelEpoch])).digest('hex');
const belongsTo = (bytes, binding) => bytes?.length > binding.length && bytes.subarray(0, binding.length).toString('ascii') === binding;

function projection(id, spec, state, keySource) {
  const { baseUrl, model, models, modelsFetchedAt } = state;
  return {
    id, configured: keySource === 'saved' || keySource === 'env',
    // GLM keeps its legacy configured flag without keySource.
    ...(id !== 'glm' ? { keySource } : {}),
    baseUrl, model, models, modelsFetchedAt,
    ...(spec.origin === 'company' ? { lockedBaseUrl: GATEWAY_ORIGIN } : {}),
  };
}

function publicProjection(id, spec, state, { keySource, apiKey, scopeMismatch }) {
  const metadata = {
    baseUrl: spec.origin !== 'company' && revealsKey(state.baseUrl, apiKey) ? (revealsKey(spec.baseUrl, apiKey) ? null : spec.baseUrl) : state.baseUrl,
    model: revealsKey(state.model, apiKey) ? '' : state.model,
    models: state.models.filter(value => !revealsKey(value, apiKey)),
    modelsFetchedAt: state.modelsFetchedAt,
  };
  return {
    ...projection(id, spec, metadata, keySource),
    ...(scopeMismatch && { scopeMismatch: true }),
    modelEfforts: modelMetadata(metadata.models, state.modelEfforts, Array.isArray, filterApiEfforts),
  };
}

function modelMetadata(models, values, valid, normalize = value => value) {
  return Object.fromEntries(models.filter(model => values && Object.hasOwn(values, model) && valid(values[model]))
    .map(model => [model, normalize(values[model])]));
}

function upstreamEfforts(id, entries, models) {
  const retained = new Set(models);
  const levels = new Map();
  const defaults = new Map();
  for (const entry of entries) {
    if (!retained.has(entry?.id)) continue;
    let raw;
    if (id === 'gala') {
      if (Object.hasOwn(entry, 'reasoning_levels')) raw = entry.reasoning_levels;
      else if (Array.isArray(entry.supported_reasoning_levels)) {
        raw = entry.supported_reasoning_levels.map(level => level?.effort);
      }
    } else if (id === 'deepseek') {
      raw = entry.effort?.supported_levels;
      const defaultLevel = entry.effort?.default_level;
      if (API_EFFORTS.includes(defaultLevel)) defaults.set(entry.id, defaultLevel);
    }
    if (Array.isArray(raw)) levels.set(entry.id, filterApiEfforts(raw));
  }
  return { modelEfforts: Object.fromEntries(levels), modelEffortDefaults: Object.fromEntries(defaults) };
}

function revealsKey(value, key) {
  return Boolean(key && (value === key || (key.length >= 4
    && (value.includes(key) || value.includes(key.slice(0, 4)) || value.includes(key.slice(-4))))));
}

export function echoesProviderKey(text, key) {
  // Detect full echoes and conventional four-character fragments.
  return Boolean(key && (text.includes(key) || text.includes(key.slice(-4)) || text.includes(key.slice(0, 4))));
}

export function redactProviderKey(text, key) {
  return echoesProviderKey(text, key)
    ? text.replaceAll(key, '［凭据已隐藏］').replaceAll(key.slice(0, 4), '［凭据已隐藏］').replaceAll(key.slice(-4), '［凭据已隐藏］') : text;
}

function maskShortKeyCompletion(payload, key) {
  const message = payload?.choices?.[0]?.message;
  const content = message?.content;
  const text = Array.isArray(content)
    ? content.map(part => {
      if (typeof part === 'string') return part;
      return typeof part?.text === 'string' ? part.text : '';
    }).join('')
    : content;
  if (typeof text === 'string' && echoesProviderKey(text, key)) message.content = '***';
}

function fetchProvider(url, { method, headers, body, signal, lookupMode }) {
  const http = new URL(url).protocol === 'http:';
  const request = http ? httpRequest : httpsRequest;
  const mode = lookupMode ?? (http ? 'local' : 'public');
  return new Promise((resolve, reject) => {
    // The HTTP client uses the checked DNS answers directly and never follows redirects.
    const req = request(url, { method, headers, signal, agent: false, lookup: providerLookup(mode) }, res => {
      resolve({ status: res.statusCode, body: Readable.toWeb(res) });
    });
    req.on('error', reject);
    req.end(body);
  });
}

class UpstreamError extends Error {
  constructor(kind, status) {
    super(kind);
    this.kind = kind;
    this.status = status;
  }
}

async function readUpstream(fetchImpl, url, init, checkEffortError, readStream) {
  const response = await fetchImpl(url, init);
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    void response.body?.cancel().catch(() => {});
    throw new UpstreamError('invalid');
  }
  if (response.status < 200 || response.status >= 300) {
    const error = new UpstreamError('http', response.status);
    if (response.status === 400 && checkEffortError && response.body) {
      const detail = await readUpstreamText(response.body, init.signal).catch(() => '');
      // Retain only the classification. Upstream error text may contain credentials.
      let fields = [detail];
      try {
        const parsed = JSON.parse(detail);
        const cause = parsed?.error ?? parsed;
        fields = [cause, cause?.message, cause?.code, cause?.param, cause?.type];
      } catch { /* Plain-text errors can also identify an unsupported parameter. */ }
      error.unsupportedEffort = fields.some(value => typeof value === 'string' && /reasoning|unknown|unsupported|thinking/i.test(value));
    } else {
      void response.body?.cancel().catch(() => {});
    }
    throw error;
  }
  if (!response.body) throw new UpstreamError('invalid');
  if (readStream) return readStream(response.body, init.signal, new UpstreamError('invalid'));
  const text = await readUpstreamText(response.body, init.signal);
  try { return JSON.parse(text); } catch { throw new UpstreamError('invalid'); }
}

async function readUpstreamText(body, signal) {
  const reader = body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512 * 1024) throw new UpstreamError('invalid');
      chunks.push(value);
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
    catch { throw new UpstreamError('invalid'); }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function providerJson(fetchImpl = fetchProvider, { baseUrl, apiKey, endpoint, body, timeoutMs, signal, lookupMode, protocol, readStream,
  assertHost = lookupMode === 'company' ? gatewayHost : undefined }) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let listener;
  try {
    combined.throwIfAborted();
    const root = baseUrl.replace(/\/+$/, '');
    const url = protocol === 'anthropic'
      ? `${root.replace(/\/v1$/, '')}/v1/${endpoint}` : `${root}/${endpoint}`;
    if ((lookupMode === 'company' && new URL(url).hostname !== gatewayHost)
      || (assertHost !== undefined && new URL(url).hostname !== assertHost)) throw new UpstreamError('invalid');
    const abort = Promise.withResolvers();
    listener = addAbortListener(combined, () => abort.reject(combined.reason));
    const headers = protocol === 'anthropic'
      ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
      : { Authorization: `Bearer ${apiKey}` };
    if (protocol === 'anthropic' || body !== undefined) headers['Content-Type'] = 'application/json';
    const init = { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error', signal: combined, ...(lookupMode !== undefined ? { lookupMode } : {}) };
    const checkEffortError = body?.reasoning_effort !== undefined || body?.thinking !== undefined;
    const payload = await Promise.race([readUpstream(fetchImpl, url, init, checkEffortError, readStream), abort.promise]);
    if (endpoint === 'chat/completions' && apiKey.length <= 8) maskShortKeyCompletion(payload, apiKey);
    return payload;
  } catch (error) {
    if (signal?.aborted) throw new UpstreamError('cancelled');
    if (timeout.aborted || ['AbortError', 'TimeoutError'].includes(error?.name)) throw new UpstreamError('timeout');
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError('network');
  } finally {
    listener?.[Symbol.dispose]();
  }
}

function modelIds(entries, key) {
  return [...new Set(entries.map(entry => entry?.id).filter(value => validModel(value)
    && !nonChatModel.test(value) && !echoesProviderKey(value, key)))].sort().slice(0, 200);
}

export async function testProviderDraft(fetchImpl, { baseUrl, protocol, apiKey, model }, now = Date.now) {
  const started = now();
  const signal = AbortSignal.timeout(15_000);
  const send = (endpoint, body) => providerJson(fetchImpl, {
    baseUrl, protocol, apiKey, endpoint, body, timeoutMs: 15_000, signal,
  });
  let modelListSupported = true;
  let models = [];
  let probing = false;
  try {
    try {
      const data = await send('models');
      if (!Array.isArray(data?.data)) throw new UpstreamError('invalid');
      models = modelIds(data.data, apiKey);
    } catch (error) {
      if (![404, 405].includes(error.status)) throw error;
      modelListSupported = false;
    }
    if (model) {
      probing = true;
      const body = { model, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] };
      await send(protocol === 'anthropic' ? 'messages' : 'chat/completions', body);
    }
    return { ok: true, models, modelListSupported, latencyMs: now() - started };
  } catch (error) {
    // Upstream bodies and transport messages can contain full or partial credentials.
    let failure = modelsError(error);
    if (signal.aborted || error.kind === 'timeout') failure = { code: 'PROVIDER_TIMEOUT', message: '接口测试超时' };
    else if (error.kind === 'network') failure = { code: 'PROVIDER_UNREACHABLE', message: '无法连接接口，请检查地址和网络' };
    else if (probing && ![401, 403, 429].includes(error.status)) {
      failure = { code: 'PROVIDER_TEST_FAILED', message: '模型对话测试失败，请检查模型和接口配置' };
    }
    const { code, message } = failure;
    return { ok: false, models: [], modelListSupported, latencyMs: now() - started, error: { code, message } };
  }
}

function modelsError(error) {
  const { status } = error;
  if (status === 401 || status === 403) return new ControlError(status, 'PROVIDER_AUTH', '鉴权失败，请检查 API Key');
  if (status === 429) return new ControlError(429, 'PROVIDER_RATE_LIMIT', '请求过于频繁，请稍后再试');
  if (status === 404 || status === 405) {
    return new ControlError(status, 'PROVIDER_MODELS_UNSUPPORTED', '该接口不提供模型列表，请直接手填模型名');
  }
  return new ControlError(502, 'PROVIDER_MODELS_FAILED', '无法获取模型列表，请检查地址或直接手填模型名');
}

export function createProviders(store, { secretStore, secretDir, cipher, fetchImpl, now = Date.now,
  home = homedir(), readFile = readFileSync, localClaudeToken, customMembers } = {}) {
  // A replacement secret store implements read/write of opaque bytes and encrypt/decrypt of buffers.
  const secrets = secretStore ?? fileSecrets(secretDir, cipher);
  const instances = new Map();
  let fallbackExpires = -Infinity;
  let fallback;

  function getProviderSpec(id) {
    if (Object.hasOwn(PROVIDER_SPECS, id)) return PROVIDER_SPECS[id];
    const member = customMembers?.get(id);
    if (!member) return undefined;
    const { label, baseUrl, model: defaultModel, protocol, authMode, apiKeyEnv } = member;
    return { label, baseUrl, defaultModel, origin: 'public', protocol, authMode, apiKeyEnv };
  }

  const listProviderIds = () => [...new Set([...Object.keys(PROVIDER_SPECS),
    ...(customMembers?.list().map(({ id }) => id) ?? [])])];

  function requireSpec(id) {
    const spec = getProviderSpec(id);
    if (!spec) throw invalidInput('未知的 Provider');
    return spec;
  }

  function instance(id) {
    if (!instances.has(id)) {
      instances.set(id, { pending: Promise.resolve(), credentialRevision: 0, lastFetch: -Infinity, fetching: false });
    }
    return instances.get(id);
  }

  function exclusive(id, action) {
    const channel = instance(id);
    const next = channel.pending.then(action);
    channel.pending = next.catch(() => {});
    return next;
  }

  async function readFallback() {
    try {
      let key;
      if (localClaudeToken !== undefined) key = await localClaudeToken();
      else {
        const settings = JSON.parse(await readFile(join(home, '.claude', 'settings.json'), 'utf8'));
        key = settings?.env?.ANTHROPIC_AUTH_TOKEN || settings?.env?.ANTHROPIC_API_KEY || settings?.ANTHROPIC_AUTH_TOKEN;
      }
      return validKey(key) ? key : undefined;
    } catch { return undefined; }
  }

  function readState(id, spec, persist = true) {
    try {
      const source = spec.authMode ? { memberBaseUrl: spec.baseUrl, memberModel: spec.defaultModel } : {};
      const { schema, baseUrl, model, models, modelsFetchedAt, channelEpoch, channelChangedAt, modelEfforts, modelEffortDefaults,
        memberBaseUrl, memberModel, savedKeyCleared } = store.provider(id, {
        schema: 1, baseUrl: spec.baseUrl, model: spec.defaultModel, models: [], modelsFetchedAt: null,
        channelEpoch: 1, channelChangedAt: null, modelEfforts: {}, modelEffortDefaults: {}, ...source,
      });
      if (schema !== 1 || baseUrl !== providerBaseUrl(baseUrl, spec.origin) || (model !== '' && !validModel(model))
        || !Array.isArray(models) || models.length > 200 || !models.every(validModel) || !validTime(modelsFetchedAt)
        || !Number.isSafeInteger(channelEpoch) || channelEpoch < 1 || !validTime(channelChangedAt)) throw new Error();
      const state = {
        schema, baseUrl, model, models, modelsFetchedAt, channelEpoch, channelChangedAt, ...source,
        ...(savedKeyCleared === true && { savedKeyCleared }),
        modelEfforts: modelMetadata(models, modelEfforts, Array.isArray, filterApiEfforts),
        modelEffortDefaults: modelMetadata(models, modelEffortDefaults, value => API_EFFORTS.includes(value)),
      };
      if (spec.authMode && memberBaseUrl !== spec.baseUrl && baseUrl !== spec.baseUrl) switchChannel(state, spec.baseUrl);
      if (spec.authMode && memberModel !== spec.defaultModel) state.model = spec.defaultModel;
      if (persist && spec.authMode && (memberBaseUrl !== spec.baseUrl || memberModel !== spec.defaultModel)) store.saveProvider(id, state);
      return state;
    } catch {
      throw new ControlError(503, 'PROVIDER_CONFIG', `${spec.authMode ? '自定义渠道' : spec.label} 配置无效，请检查 providers/${id}.json`);
    }
  }

  function switchChannel(state, baseUrl) {
    Object.assign(state, { baseUrl, channelEpoch: state.channelEpoch + 1, channelChangedAt: store.at(),
      models: [], modelsFetchedAt: null, modelEfforts: {}, modelEffortDefaults: {} });
  }

  async function readSecret(id, spec) {
    if (spec.authMode === 'env') return undefined;
    try { return await secrets.read(id); }
    catch { throw unavailableStorage(PROVIDER_SPECS[id]?.label); }
  }

  async function credentials(id, spec, state, bytes, decrypt = true) {
    if (spec.authMode === 'env') {
      const apiKey = state.savedKeyCleared ? undefined : (process.env[spec.apiKeyEnv] || undefined);
      return { apiKey, keySource: apiKey ? 'env' : 'none' };
    }
    const binding = scope(state);
    if (belongsTo(bytes, binding)) {
      if (!decrypt) return { keySource: 'saved' };
      try {
        const plaintext = (await secrets.decrypt(bytes.subarray(binding.length))).toString('utf8');
        const key = plaintext.slice(binding.length);
        if (!plaintext.startsWith(binding) || !validKey(key)) throw new Error();
        return { apiKey: key, keySource: 'saved' };
      } catch { throw unavailableStorage(PROVIDER_SPECS[id]?.label); }
    }
    if (id === 'gala' && !state.savedKeyCleared) {
      const started = now();
      if (started >= fallbackExpires) {
        fallbackExpires = started + 60_000;
        fallback = readFallback();
      }
      const apiKey = await fallback;
      if (apiKey) return { apiKey, keySource: 'local-claude', scopeMismatch: bytes != null };
    }
    return { apiKey: undefined, keySource: 'none', scopeMismatch: bytes != null };
  }

  async function loadState(id) {
    const spec = requireSpec(id);
    const state = readState(id, spec);
    const credential = await credentials(id, spec, state, await readSecret(id, spec));
    if (id === 'glm') return { ...state, apiKey: credential.apiKey };
    if (!credential.apiKey) throw unconfigured();
    const transport = spec.origin === 'company'
      ? { lookupMode: 'company', assertHost: gatewayHost } : {};
    return { ...state, apiKey: credential.apiKey, keySource: credential.keySource, ...transport,
      ...(spec.protocol && { protocol: spec.protocol }) };
  }

  const publicState = id => exclusive(id, async () => {
    const spec = requireSpec(id);
    const state = readState(id, spec);
    return publicProjection(id, spec, state, await credentials(id, spec, state, await readSecret(id, spec), id !== 'glm'));
  });
  const load = id => exclusive(id, () => loadState(id));

  function update(id, { apiKey, clearKey, baseUrl, model, suppressFallback, resumeEnvKey }) {
    return exclusive(id, async () => {
      const spec = requireSpec(id);
      if (spec.authMode === 'env' && (apiKey !== undefined || (clearKey === true && !suppressFallback))) {
        throw invalidInput('该渠道通过环境变量提供 API Key');
      }
      const current = readState(id, spec, false);
      if (apiKey !== undefined) {
        if (typeof apiKey !== 'string' || /\p{Cc}/u.test(apiKey) || !validKey(apiKey.trim())) {
          throw invalidInput('API Key 须为 1 至 512 个字符，且不能含控制字符');
        }
        apiKey = apiKey.trim();
      }
      if (clearKey !== undefined && typeof clearKey !== 'boolean') throw invalidInput('清除 Key 选项无效');
      if (clearKey && apiKey) throw invalidInput('请在保存新 Key 和清除旧 Key 中选择一项');
      const nextUrl = baseUrl === undefined ? current.baseUrl : providerBaseUrl(baseUrl, spec.origin);
      const nextModel = model === undefined ? current.model : model;
      if (nextModel !== '' && !validModel(nextModel)) throw invalidInput('模型名称无效');
      if (apiKey && [nextUrl, nextModel].some(value => value === apiKey || (apiKey.length >= 4 && value.includes(apiKey)))) {
        throw invalidInput('请只在 API Key 输入框填写凭据');
      }
      const previous = await readSecret(id, clearKey && spec.authMode === 'env' ? {} : spec);
      const changed = nextUrl !== current.baseUrl;
      if (changed && belongsTo(previous, scope(current)) && !apiKey && !clearKey) {
        throw invalidInput('切换接口地址时请重新输入该渠道的 API Key 或先清除旧 Key');
      }
      const next = { ...current, baseUrl: nextUrl, model: nextModel };
      if ((id === 'gala' || spec.authMode === 'env') && clearKey) {
        if (suppressFallback) next.savedKeyCleared = true;
        else delete next.savedKeyCleared;
      }
      if (apiKey || resumeEnvKey) delete next.savedKeyCleared;
      if (changed) switchChannel(next, nextUrl);
      else if (apiKey) next.models = next.models.filter(value => !echoesProviderKey(value, apiKey));

      const credential = id === 'glm' ? undefined : apiKey ? { apiKey, keySource: 'saved' }
        : await credentials(id, spec, next, clearKey ? undefined : previous);
      if (credential) {
        // A damaged saved credential can still be replaced or cleared.
        const priorCredential = apiKey || clearKey
          ? await credentials(id, spec, current, previous).catch(() => undefined) : undefined;
        const keys = [credential.apiKey, priorCredential?.apiKey];
        const exposesCredential = value => keys.some(key => revealsKey(value, key));
        if ((baseUrl !== undefined && exposesCredential(nextUrl)) || (model !== undefined && exposesCredential(nextModel))) {
          throw invalidInput('请只在 API Key 输入框填写凭据');
        }
        if (exposesCredential(next.model)) next.model = '';
        next.models = next.models.filter(value => !exposesCredential(value));
      }

      next.modelEfforts = modelMetadata(next.models, next.modelEfforts, Array.isArray);
      next.modelEffortDefaults = modelMetadata(next.models, next.modelEffortDefaults, value => API_EFFORTS.includes(value));

      let bytes = previous;
      if (apiKey || clearKey) {
        try {
          if (apiKey) {
            // Bound inside the ciphertext as well, so an interrupted channel switch cannot pair the key with the wrong URL.
            const binding = scope(next);
            const encrypted = await secrets.encrypt(Buffer.from(binding + apiKey, 'utf8'));
            bytes = Buffer.concat([Buffer.from(binding, 'ascii'), encrypted]);
          } else bytes = undefined;
          await secrets.write(id, bytes);
        } catch { throw unavailableStorage(PROVIDER_SPECS[id]?.label); }
      }
      try { store.saveProvider(id, next); }
      catch (error) {
        if (apiKey || clearKey) await secrets.write(id, previous);
        throw error;
      }
      if (apiKey || clearKey) instance(id).credentialRevision++;
      return publicProjection(id, spec, next, credential ?? await credentials(id, spec, next, bytes, false));
    });
  }

  async function savedKey(id, baseUrl, protocol) {
    return exclusive(id, async () => {
      const spec = getProviderSpec(id);
      if (!spec || spec.authMode === 'env' || (spec.protocol ?? 'openai') !== protocol) return undefined;
      const state = readState(id, spec);
      if (state.baseUrl !== baseUrl) return undefined;
      const bytes = await readSecret(id, spec);
      if (!belongsTo(bytes, scope(state))) return undefined;
      return (await credentials(id, spec, state, bytes)).apiKey;
    });
  }

  async function fetchModels(id) {
    requireSpec(id);
    const channel = instance(id);
    const snapshot = await exclusive(id, async () => {
      const started = now();
      if (channel.fetching || started - channel.lastFetch < 2000) throw modelsError({ status: 429 });
      const config = await loadState(id);
      if (!config.apiKey) throw unconfigured();
      channel.fetching = true;
      channel.lastFetch = started;
      return { config, revision: channel.credentialRevision };
    });
    try {
      let data;
      try {
        data = await providerJson(fetchImpl, { ...snapshot.config, endpoint: 'models', timeoutMs: 10_000 });
        if (!Array.isArray(data?.data)) throw new UpstreamError('invalid');
      } catch (error) { throw modelsError(error); }
      const models = modelIds(data.data, snapshot.config.apiKey);
      const effortMetadata = upstreamEfforts(id, data.data, models);
      return await exclusive(id, async () => {
        const changed = () => new ControlError(409, 'PROVIDER_CHANGED', '接口配置已变更，请重新拉取模型列表');
        const spec = getProviderSpec(id);
        if (!spec) throw changed();
        const current = readState(id, spec);
        if (current.channelEpoch !== snapshot.config.channelEpoch || channel.credentialRevision !== snapshot.revision
          || spec.protocol !== snapshot.config.protocol) throw changed();
        const bytes = await readSecret(id, spec);
        const credential = await credentials(id, spec, current, bytes, id !== 'glm');
        if (id !== 'glm' && credential.apiKey !== snapshot.config.apiKey) throw changed();
        const next = { ...current, models, modelsFetchedAt: store.at(), ...effortMetadata };
        store.saveProvider(id, next);
        return { provider: publicProjection(id, spec, next, credential), fetchedCount: models.length };
      });
    } finally { channel.fetching = false; }
  }

  function clearSecretAndMeta(id) {
    if (!getProviderSpec(id) && !(typeof id === 'string' && memberIdPattern.test(id) && /^c-[a-z0-9-]{1,40}$/.test(id))) {
      throw invalidInput('未知的 Provider');
    }
    return exclusive(id, async () => {
      const meta = safePath(store.dataRoot, 'providers', id + '.json');
      try {
        if (secrets.remove) await secrets.remove(id);
        else await secrets.write(id, undefined);
      } catch { throw unavailableStorage(PROVIDER_SPECS[id]?.label); }
      const channel = instance(id);
      channel.credentialRevision++;
      channel.lastFetch = -Infinity;
      rmSync(meta, { force: true });
    });
  }

  return { publicState, load, update, fetchModels, savedKey, clearSecretAndMeta, getProviderSpec, listProviderIds, listIds: listProviderIds };
}
