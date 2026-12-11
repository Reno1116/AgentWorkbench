import { providerJson, redactProviderKey } from '../providers.mjs';
import { contextualPrompt } from '../relay.mjs';
import { failure, systemPrompt } from './openai-chat.mjs';

export function anthropicMessages({ id, label, providers, fetchImpl }) {
  return {
    auditArgs: [id, 'POST', 'messages'],
    async probe(saved, modelOverride) {
      const { configured, model, keySource } = saved ?? await providers?.publicState(id) ?? {};
      if (!configured && keySource !== 'env') return { status: 'missing', detail: '未配置 API Key' };
      if (!modelOverride && !model) return { status: 'missing', detail: '未选定模型' };
      return { status: 'ready', detail: '通过 Anthropic Messages API 接入' };
    },
    async *dispatch(ctx) {
      if (ctx.mode === 'write' || !providers) {
        yield { type: 'error', code: 'ADAPTER_OFFLINE', message: '该渠道仅支持聊天' };
        return;
      }
      try {
        ctx.signal?.throwIfAborted();
        const { baseUrl, apiKey, model: savedModel, channelEpoch, channelChangedAt, lookupMode, assertHost } = await providers.load(id);
        const model = ctx.model || savedModel;
        if (!apiKey || !model) {
          yield { type: 'error', code: 'ADAPTER_OFFLINE', message: '接口或模型未配置' };
          return;
        }
        if (channelChangedAt && ctx.at && ctx.at < channelChangedAt) {
          yield { type: 'error', code: 'ADAPTER_ERROR', message: '接口地址已切换，请重新发送本轮消息' };
          return;
        }
        const inChannel = entry => (!channelChangedAt || entry.at >= channelChangedAt)
          && (entry.channelEpoch === undefined || entry.channelEpoch === channelEpoch);
        const prompt = ctx.quote && !inChannel(ctx.quote) ? ctx.text : ctx.prompt;
        const history = (ctx.guest ? [] : ctx.history ?? []).filter(inChannel);
        const messages = [];
        for (const { role, content } of [...history, { role: 'user', content: prompt }]) {
          if (!['user', 'assistant'].includes(role) || typeof content !== 'string' || !content.trim()) continue;
          const previous = messages.at(-1);
          if (previous?.role === role) previous.content += '\n\n' + content;
          else if (previous || role === 'user') messages.push({ role, content });
        }
        const system = contextualPrompt({ prompt: systemPrompt(label), guest: ctx.guest,
          allowSilence: ctx.allowSilence, instruction: ctx.instruction });
        const payload = await providerJson(fetchImpl, {
          baseUrl, apiKey, lookupMode, assertHost, endpoint: 'messages', protocol: 'anthropic',
          timeoutMs: 120_000, signal: ctx.signal, body: { model, system, messages, max_tokens: 4096, stream: false },
        });
        ctx.signal?.throwIfAborted();
        const text = Array.isArray(payload?.content) ? payload.content
          .filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('') : '';
        if (!text.trim()) {
          if (!ctx.allowSilence) yield { type: 'error', code: 'ADAPTER_ERROR', message: '模型未返回回复文本' };
          return;
        }
        yield { type: 'message', text: redactProviderKey(text, apiKey), format: 'markdown', channelEpoch };
      } catch (error) { yield failure(error, ctx.signal, label); }
    },
  };
}
