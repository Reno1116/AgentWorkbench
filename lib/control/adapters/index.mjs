import { ControlError, memberIdPattern, modelPattern, providerBaseUrl, safePath } from '../security.mjs';
import { readControlFile } from '../store.mjs';
import { channelAccessStore, channelClosed, companyCodexPaused, pausedModel } from '../channel-access.mjs';
import { createClaudeStreamAdapter } from './claude-stream.mjs';
import { createCodexAppAdapter, resolveNpmCli } from './codex-app.mjs';
import { findOnPath } from './gemini.mjs';
import { claudeGala } from './claude-gala.mjs';
import { claudeMe } from './claude-me.mjs';
import { codexGala } from './codex-gala.mjs';
import { codexMe } from './codex-me.mjs';
import { gemini } from './gemini.mjs';
import { anthropicMessages } from './anthropic-messages.mjs';
import { galax } from './galax.mjs';
import { openaiChat } from './openai-chat.mjs';
import { cachedCliOptions, claudeEfforts, codexEfforts } from '../models/catalog.mjs';

const claudeModels = ['opus', 'sonnet', 'haiku'];
const codexModels = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6-astra'];
const writeCapabilities = ['read', 'write', 'review'];
const visionMembers = new Set(['galax', 'claude-gala', 'codex-me', 'codex-gala', 'gemini']);
const presets = new Map([
  ['claude-gala', { accessType: 'cli', writeTransport: 'claude-stream', label: 'Claude · gala', vendor: 'claude', accountKind: 'company', channel: 'claude-gala', steerKind: 'queue', command: 'claude-gala', parser: 'claude-gala', supportedModels: claudeModels, supportedEfforts: claudeEfforts }],
  ['claude-me', { accessType: 'cli', writeTransport: 'winhands', label: 'Claude · me', vendor: 'claude', accountKind: 'personal', channel: 'claude-me', steerKind: 'queue', command: 'claude-me', parser: 'claude-me', supportedModels: claudeModels, supportedEfforts: [] }],
  ['codex-me', { accessType: 'cli', writeTransport: 'codex-app', label: 'Codex · me', vendor: 'codex', accountKind: 'personal', channel: 'codex', steerKind: 'queue', command: 'codex-me', parser: 'codex-me', supportedModels: codexModels, supportedEfforts: codexEfforts, capabilities: writeCapabilities }],
  ['codex-gala', { accessType: 'cli', writeTransport: 'codex-app', label: 'Codex · gala', vendor: 'codex', accountKind: 'company', channel: 'codex-gala', steerKind: 'queue', command: 'codex-gala', parser: 'codex-gala', supportedModels: codexModels, supportedEfforts: codexEfforts, capabilities: writeCapabilities }],
  ['deepseek', { accessType: 'api', writeTransport: 'claude-stream', label: 'DeepSeek', vendor: 'deepseek', accountKind: 'third-party', channel: 'deepseek', steerKind: 'queue', supportedModels: [], supportedEfforts: ['low', 'high', 'max'], allowCustomModel: true }],
  ['gemini', { accessType: 'cli', writeTransport: 'agy-acp', label: 'Gemini', vendor: 'gemini', accountKind: 'third-party', steerKind: 'none', supportedModels: [], supportedEfforts: [] }],
  ['gala', { label: 'Gala · 网关', vendor: 'gateway', accountKind: 'company', accessType: 'api', writeTransport: 'codex-app', steerKind: 'queue', supportedModels: [], supportedEfforts: ['low', 'medium', 'high'], allowCustomModel: true }],
  ['glm', { accessType: 'api', writeTransport: 'claude-stream', label: 'GLM', vendor: 'glm', accountKind: 'third-party', steerKind: 'queue', supportedModels: [], supportedEfforts: ['low', 'high', 'max'], allowCustomModel: true }],
  ['galax', { accessType: 'cli', writeTransport: 'none', label: 'Galax · 多模态', vendor: 'galax', accountKind: 'company', steerKind: 'queue', command: 'galax', parser: 'galax', supportedModels: [], supportedEfforts: [], allowCustomModel: true, capabilities: ['read'] }],
]);
const defaults = {
  schema: 2,
  members: Array.from(presets, ([id, { command, parser }]) => ({
    id, enabled: true, ...(command ? { command, parser, args: [] } : {}),
  })),
};
function companyCodex(options) {
  const adapter = codexGala(options);
  return {
    ...adapter,
    dispatch(req) {
      if (req.mode !== 'write' && !req.onPermissionRequest) return adapter.dispatch(req);
      const model = req.model || 'gpt-6.2-sol';
      return adapter.dispatch({ ...req, model: model.includes('/') ? model : `ccs-gala/${model}` });
    },
  };
}

const factories = new Map([['claude-gala', claudeGala], ['claude-me', claudeMe], ['codex-me', codexMe], ['codex-gala', companyCodex], ['galax', galax]]);

function readMembers(store) {
  const invalid = () => new ControlError(503, 'ADAPTER_CONFIG', '成员配置无效，请检查 adapters.json');
  let config;
  try { config = store.config('adapters.json', defaults); }
  catch (error) { if (error instanceof SyntaxError) throw invalid(); throw error; }
  if (![1, 2].includes(config?.schema) || !Array.isArray(config.members)) throw invalid();
  const members = new Map();
  const savedIds = new Set(config.members.map(entry => entry?.id));
  const missing = defaults.members.filter(({ id }) => !savedIds.has(id));
  const migrated = config.schema === 1 ? {
    schema: 2,
    members: [...config.members.map(entry => entry?.id === 'codex-gala' ? { ...entry, enabled: true } : entry), ...missing],
  } : undefined;
  for (const entry of migrated?.members ?? [...config.members, ...missing]) {
    if (entry?.id === 'codex' && entry.command == null) continue;
    if (typeof entry?.id !== 'string' || !memberIdPattern.test(entry.id) || entry.id === 'all'
      || members.has(entry.id) || typeof entry.enabled !== 'boolean'
      || Object.keys(entry).some(key => !['id', 'enabled', 'label', 'command', 'parser', 'args', 'protocol', 'baseUrl', 'model', 'apiKeyEnv'].includes(key))) throw invalid();
    const preset = presets.get(entry.id);
    const command = entry.command ?? preset?.command;
    const parser = entry.parser ?? preset?.parser;
    const args = entry.args ?? [];
    const label = entry.label ?? preset?.label ?? entry.id;
    if (typeof label !== 'string' || !label.trim() || label.length > 56 || !Array.isArray(args)) throw invalid();
    const customApi = !preset && command === undefined && ['anthropic', 'openai'].includes(entry.protocol);
    let apiConfig;
    if (customApi) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(entry.apiKeyEnv ?? '') || !modelPattern.test(entry.model ?? '')) throw invalid();
      try {
        apiConfig = { protocol: entry.protocol, baseUrl: providerBaseUrl(entry.baseUrl), model: entry.model, apiKeyEnv: entry.apiKeyEnv };
      } catch { throw invalid(); }
    } else if (['protocol', 'baseUrl', 'model', 'apiKeyEnv'].some(key => Object.hasOwn(entry, key))) throw invalid();
    const profile = preset ?? presets.get(command) ?? (customApi && {
      accessType: 'api', vendor: entry.protocol, accountKind: 'third-party', steerKind: 'queue',
      writeTransport: entry.protocol === 'anthropic' ? 'claude-stream' : 'codex-app', apiConfig,
    });
    if (!profile || (preset && preset.command !== command)) throw invalid();
    if (command === undefined) {
      if (parser !== undefined || args.length) throw invalid();
    } else if (!factories.has(command) || parser !== command || (args.length !== 0 && !(
      command === 'codex-me' && args.length === 2 && args[0] === '-Effort' && codexEfforts.includes(args[1])
    ))) throw invalid();
    members.set(entry.id, {
      supportedModels: [], supportedEfforts: [], allowCustomModel: true,
      supportsVision: visionMembers.has(preset ? entry.id : command),
      ...profile, capabilities: profile.capabilities ?? writeCapabilities,
      id: entry.id, label, enabled: entry.enabled, command, parser, args,
    });
  }
  if (migrated) store.saveConfig?.('adapters.json', migrated);
  return members;
}

export function adapterIdentities(store) {
  const members = readMembers({ config: (name, defaults) => store.config(name, defaults, { initialize: false }) });
  return new Map([...members].map(([id, { label }]) => [id, label]));
}

function apiAdapter(member, providers, fetchImpl, nativeOptions) {
  const { id, label, writeTransport, apiConfig } = member;
  const source = apiConfig ? {
    async publicState() {
      return { configured: Boolean(process.env[apiConfig.apiKeyEnv]), model: apiConfig.model };
    },
    async load() {
      return { baseUrl: apiConfig.baseUrl, model: apiConfig.model, apiKey: process.env[apiConfig.apiKeyEnv] };
    },
  } : providers;
  const chat = (member.protocol === 'anthropic' || apiConfig?.protocol === 'anthropic'
    ? anthropicMessages : openaiChat)({ id, label, providers: source, fetchImpl });
  if (member.origin === 'custom') return chat;
  return {
    ...chat,
    async *dispatch(req) {
      if (req.mode !== 'write' && !apiConfig) {
        yield* chat.dispatch(req);
        return;
      }
      let config;
      try { config = await source?.load(id); }
      catch { /* Provider may be unconfigured or no longer available. */ }
      const model = req.model || config?.model;
      if (!config?.apiKey || !model || !config.baseUrl) {
        yield { type: 'error', code: 'ADAPTER_OFFLINE', message: '接口或模型未配置' };
        return;
      }
      const { baseUrl, apiKey } = config;
      if (writeTransport === 'claude-stream') {
        const cli = findOnPath('claude');
        const invocation = cli && resolveNpmCli(cli, '@anthropic-ai/claude-code', ['bin/claude.exe', 'cli.js']);
        const command = invocation?.command;
        if (!command && !nativeOptions.claude?.command && !nativeOptions.claude?.fixture) {
          if (req.mode !== 'write') yield* chat.dispatch(req);
          else yield { type: 'degraded', reason: 'handshake_failed', detail: '未找到本机 Claude CLI', forcedReadOnly: true };
          return;
        }
        const adapter = createClaudeStreamAdapter({
          command, args: invocation?.args ?? [], apiBaseUrl: baseUrl, apiKey, model, supportsEffort: true, ...nativeOptions.claude,
        });
        let emitted = false;
        let fellBack = false;
        for await (const event of adapter.dispatch({ ...req, model })) {
          if (!emitted && req.mode !== 'write' && event.type === 'degraded') {
            fellBack = true;
            yield* chat.dispatch(req);
            break;
          }
          emitted = true;
          yield event;
        }
        if (fellBack) return;
      } else {
        const adapter = createCodexAppAdapter({ providerId: id, baseUrl, apiKey, model, ...nativeOptions.codex });
        if (req.mode !== 'write' && (await adapter.probe()).status !== 'ready') yield* chat.dispatch(req);
        else yield* adapter.dispatch({ ...req, model });
      }
    },
  };
}

export function createRegistry(store, fixtures = new Map(), { providers, fetchImpl, nativeOptions = {}, customMembers, galaxDataRoot = store.dataRoot } = {}) {
  const permissions = channelAccessStore(store);
  const paused = member => companyCodexPaused() && member.command === 'codex-gala' && !fixtures.has(member.id);
  const geminiAdapter = gemini(nativeOptions.gemini);
  const galaxAdapter = factories.get('galax')({ dataRoot: galaxDataRoot, ...nativeOptions.galax });
  function catalog() {
    const members = readMembers(store);
    for (const member of members.values()) {
      const api = member.accessType === 'api';
      Object.assign(member, { origin: 'builtin', kind: api ? 'api' : 'cli',
        protocol: api ? 'openai' : null, authMode: api ? 'stored' : 'cli',
        apiKeyEnv: null, templateId: null });
    }
    for (const member of customMembers?.list() ?? []) {
      if (members.has(member.id)) continue;
      members.set(member.id, { ...member, origin: 'custom', kind: 'api', accessType: 'api',
        accountKind: 'third-party', steerKind: 'queue', writeTransport: 'none', capabilities: ['read'],
        supportedModels: [], supportedEfforts: ['low', 'medium', 'high'], allowCustomModel: true });
    }
    for (const [id, { models, efforts }] of cachedCliOptions(store.dataRoot)) {
      const member = members.get(id);
      if (!member) continue;
      if (models.length) member.supportedModels = models;
      if (efforts.length && id !== 'claude-me') member.supportedEfforts = efforts;
    }
    return members;
  }
  function savedModelOverride(id) {
    if (!store.dataRoot) return undefined;
    try {
      const bytes = readControlFile(safePath(store.dataRoot, 'settings.json'));
      const value = bytes && JSON.parse(bytes.toString('utf8'))?.memberOverrides?.[id]?.model;
      return typeof value === 'string' && modelPattern.test(value) ? value : undefined;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }

  async function members(gates, configured = catalog(), providerStates) {
    const entries = [...configured.values()];
    const access = permissions.read();
    return new Map(await Promise.all(entries.map(async member => {
      const { id, label, vendor, accountKind, channel, steerKind, accessType, writeTransport, command, args, enabled,
        capabilities, supportedModels, supportedEfforts, allowCustomModel } = member;
      let adapter = fixtures.get(id);
      if (!adapter) {
        adapter = command === 'galax' ? galaxAdapter
          : command ? factories.get(command)({ args, ...nativeOptions[command] })
          : id === 'gemini' ? geminiAdapter : apiAdapter(member, providers, fetchImpl, nativeOptions);
      }
      const { origin, kind, protocol, authMode, apiKeyEnv, templateId } = member;
      const channelAccess = permissions.get(id, access);
      const suspended = paused(member);
      const gated = suspended || channelClosed(member, gates);
      const gateClosed = enabled && gated;
      let models = supportedModels;
      const disabled = !enabled || gateClosed;
      let sample;
      let provider;
      let modelOverride;
      try {
        provider = accessType === 'api' && providers && !member.apiConfig
          ? (providerStates?.[id] ?? await providers.publicState(id))
          : undefined;
        if (provider) models = provider.models ?? supportedModels;
        if (kind === 'api' && !provider?.model) modelOverride = savedModelOverride(id);
        if (kind === 'cli' && (!channelAccess.install || suspended)) {
          sample = { status: 'offline', detail: '关闭了安装检查，无法确认渠道是否可用' };
        } else if (kind === 'cli' || !disabled) sample = await adapter.probe(provider, provider && modelOverride);
      } catch {
        sample = { status: 'offline', detail: '未能识别适配器状态' };
      }
      let hasKey = false;
      let configReason = 'ok';
      if (kind === 'cli') {
        const loginMissing = /登录|未认证|未授权|鉴权|\b(?:auth|unauthenticated|unauthorized|authentication)\b/i;
        if (sample.status !== 'ready' && loginMissing.test(sample.detail ?? '')) configReason = 'cli_unauthed';
        else if (sample.status === 'missing') configReason = 'cli_missing';
      } else {
        const envName = apiKeyEnv ?? member.apiConfig?.apiKeyEnv;
        hasKey = envName ? (provider?.keySource === undefined ? Boolean(process.env[envName]) : provider.keySource === 'env')
          : Boolean(provider?.configured || provider?.keySource === 'local-claude');
        if (authMode !== 'env' && provider?.scopeMismatch) configReason = 'scope_mismatch';
        else if (!hasKey) configReason = authMode === 'env' ? 'env_missing' : 'no_key';
        else if (!(provider?.model || member.apiConfig?.model || modelOverride)) configReason = 'no_model';
      }
      if (disabled) sample = { status: 'disabled', detail: suspended ? '公司 Codex 通道已暂停' : gateClosed ? '模型门禁已关闭' : undefined };
      const available = sample.status === 'ready' && typeof adapter.dispatch === 'function';
      if (typeof adapter.dispatch === 'function' && !fixtures.has(id) && companyCodexPaused()) {
        const transport = adapter;
        adapter = { ...transport, async *dispatch(req) {
          if (suspended || pausedModel(req.model || modelOverride || provider?.model || member.apiConfig?.model)) {
            yield { type: 'error', code: 'CHANNEL_PAUSED', message: '公司 Codex 通道已暂停' };
            return;
          }
          yield* transport.dispatch(req);
        } };
      }
      const status = available ? 'idle' : sample.status === 'ready' ? 'offline' : sample.status;
      const publicMember = {
        id, label, vendor, accountKind, icon: vendor, enabled, steerKind, accessType, writeTransport,
        supportsVision: member.supportsVision === true,
        origin, kind, protocol, authMode, apiKeyEnv, hasKey, templateId, gated, channelAccess,
        baseUrl: kind === 'cli' ? null : provider ? (provider.baseUrl ?? null) : (member.apiConfig?.baseUrl ?? null),
        configState: configReason === 'ok' ? 'configured' : 'unconfigured', configReason,
        ...(accessType === 'api' && {
          defaultModel: provider?.model ?? member.apiConfig?.model ?? '',
          modelEfforts: provider?.modelEfforts ?? {},
        }),
        degraded: null, writeCapable: capabilities.includes('write'),
        capabilities, supportedModels: models, supportedEfforts, allowCustomModel, status, detail: sample.detail, available,
      };
      return [id, { publicMember, adapter, gateClosed, channel, probe: sample.status, sessionKey: command ?? id }];
    })));
  }

  function setBuiltinEnabled(id, enabled) {
    const config = store.config('adapters.json', defaults);
    const entry = config.members.find(member => member.id === id);
    if (entry) entry.enabled = enabled;
    else config.members.push({ ...defaults.members.find(member => member.id === id), enabled });
    store.saveConfig('adapters.json', config);
  }

  return { catalog, members, setBuiltinEnabled, paused, savedModelOverride,
    channelAccess: permissions.get, updateAccess: permissions.update };
}
