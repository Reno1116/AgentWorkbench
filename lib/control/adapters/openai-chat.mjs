import { echoesProviderKey, providerJson } from '../providers.mjs';

import { contextualPrompt, isSilentReply } from '../relay.mjs';

const systemPrompt = label => `你是协作工作台房间内的 ${label} 成员，只负责当前项目的只读分析与问答。请按发言者标识区分用户、其他房间成员和你自己的回复。`;
const missingKey = '未配置 API Key，请在设置中填写';
const missingModel = '未选定模型，请在设置中拉取或手填模型名';
export const effortFallback = '\n\n> 注：当前模型不支持该思考强度参数，已按渠道默认重新运行。';
const cancelled = '已取消回复';
const errorEvent = (code, message) => ({ type: 'error', code, message });

function failure(error, signal, label) {
  if (signal?.aborted || error.kind === 'cancelled') return errorEvent('CANCELLED', cancelled);
  if (error.code === 'PROVIDER_UNCONFIGURED') return errorEvent('ADAPTER_OFFLINE', missingKey);
  if (error.status === 401 || error.status === 403) return errorEvent('PROVIDER_AUTH', `${label} 鉴权失败，请检查 API Key`);
  if (error.status === 429) return errorEvent('PROVIDER_RATE_LIMIT', `${label} 请求过于频繁，请稍后再试`);
  if (error.kind === 'timeout') return errorEvent('PROVIDER_TIMEOUT', `${label} 回复超时，请稍后再试`);
  if (error.kind === 'network') return errorEvent('PROVIDER_UNREACHABLE', `无法连接 ${label}，请检查接口地址和网络`);
  return errorEvent('ADAPTER_ERROR', `${label} 返回异常，请稍后再试`);
}

function replyText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => {
    if (typeof part === 'string') return part;
    return ['text', 'output_text', undefined].includes(part?.type) && typeof part?.text === 'string' ? part.text : '';
  }).join('');
}

export function openaiChat({ id, label, providers, fetchImpl }) {
  return {
    auditArgs: [id, 'POST', 'chat/completions'],
    async probe(saved, modelOverride) {
      const { configured, model, keySource } = saved ?? await providers?.publicState(id) ?? {};
      if (!configured && keySource !== 'local-claude') return { status: 'missing', detail: missingKey };
      if (!modelOverride && !model) return { status: 'missing', detail: missingModel };
      return { status: 'ready', detail: '通过 API 接入（房间多轮对话）' };
    },
    async *dispatch(ctx) {
      if (ctx.mode === 'write') {
        yield errorEvent('ADAPTER_OFFLINE', `${label} 不支持写入`);
        return;
      }
      if (!providers) {
        yield errorEvent('ADAPTER_OFFLINE', missingKey);
        return;
      }
      try {
        ctx.signal?.throwIfAborted();
        const { baseUrl, apiKey, model: savedModel, channelEpoch, channelChangedAt, lookupMode, assertHost } = await providers.load(id);
        const model = ctx.model || savedModel;
        ctx.signal?.throwIfAborted();
        if (!apiKey || !model) {
          yield errorEvent('ADAPTER_OFFLINE', apiKey ? missingModel : missingKey);
          return;
        }
        if (channelChangedAt && ctx.at && ctx.at < channelChangedAt) {
          yield errorEvent('ADAPTER_ERROR', `${label} 接口地址已切换，请重新发送本轮消息`);
          return;
        }
        const inChannel = entry => (!channelChangedAt || entry.at >= channelChangedAt)
          && (entry.channelEpoch === undefined || entry.channelEpoch === channelEpoch);
        const history = (ctx.guest ? [] : ctx.history ?? []).filter(inChannel).map(({ role, content }) => ({ role, content }));
        const prompt = ctx.quote && !inChannel(ctx.quote) ? ctx.text : ctx.prompt;
        const body = { model, messages: [{ role: 'system', content: contextualPrompt({ prompt: systemPrompt(label), guest: ctx.guest, allowSilence: ctx.allowSilence, instruction: ctx.instruction }) }, ...history, { role: 'user', content: prompt }], stream: false };
        const send = body => providerJson(fetchImpl, {
          baseUrl, apiKey, lookupMode, assertHost, endpoint: 'chat/completions', signal: ctx.signal, timeoutMs: 120_000, body,
        });
        const effortParams = !ctx.effort ? {} : ctx.effort === 'none' && ['glm', 'deepseek'].includes(id)
          ? { thinking: { type: 'disabled' } } : { reasoning_effort: ctx.effort };
        let downgraded = false;
        let payload;
        try {
          payload = await send({ ...body, ...effortParams });
        } catch (error) {
          if (!ctx.effort || error.status !== 400 || !error.unsupportedEffort) throw error;
          downgraded = true;
          payload = await send(body);
        }
        ctx.signal?.throwIfAborted();
        const text = replyText(payload?.choices?.[0]?.message?.content);
        if (!text.trim()) {
          if (!ctx.allowSilence) yield errorEvent('ADAPTER_ERROR', `${label} 未返回回复文本`);
          return;
        }
        const safeText = echoesProviderKey(text, apiKey)
          ? text.replaceAll(apiKey, '［凭据已隐藏］').replaceAll(apiKey.slice(-4), '［凭据已隐藏］') : text;
        const showFallback = downgraded && !(ctx.allowSilence && isSilentReply(safeText));
        yield {
          type: 'message', text: showFallback ? safeText + effortFallback : safeText, format: 'markdown', channelEpoch,
          ...(showFallback && { effortDefaulted: true }),
        };
      } catch (error) { yield failure(error, ctx.signal, label); }
    },
  };
}
