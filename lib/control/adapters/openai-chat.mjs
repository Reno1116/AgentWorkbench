import { providerJson, redactProviderKey } from '../providers.mjs';

import { contextualPrompt, isSilentReply } from '../relay.mjs';

export const systemPrompt = label => `你是协作工作台房间内的 ${label} 成员，只负责当前项目的只读分析与问答。请按发言者标识区分用户、其他房间成员和你自己的回复。`;
const missingKey = '未配置 API Key，请在设置中填写';
const missingModel = '未选定模型，请在设置中拉取或手填模型名';
export const effortFallback = '\n\n> 注：当前模型不支持该思考强度参数，已按渠道默认重新运行。';
const cancelled = '已取消回复';
const errorEvent = (code, message) => ({ type: 'error', code, message });

export function failure(error, signal, label) {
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

// A key or one of its conventional four-character fragments may span several deltas.
// Hold only an ambiguous suffix so ordinary text is delivered immediately.
function safePublisher(ctx, key) {
  const masks = [key, key.slice(0, 4), key.slice(-4)];
  let tail = '', beginning = true;
  return (chunk, final = false) => {
    tail += chunk;
    if (beginning && ctx.allowSilence && '[[pass]]'.startsWith(tail.trim())) return;
    beginning = false;
    let offset = 0;
    while (offset < tail.length) {
      if (!final && tail.length - offset < key.length && masks.some(mask =>
        mask.length > tail.length - offset && mask.startsWith(tail.slice(offset)))) break;
      const match = masks.find(mask => tail.startsWith(mask, offset));
      offset += match?.length ?? 1;
    }
    const text = redactProviderKey(tail.slice(0, offset), key);
    tail = tail.slice(offset);
    if (text) ctx.onActivity({ kind: 'text', text });
  };
}

// Some OpenAI-compatible models use inline reasoning tags instead of a dedicated field.
function publicContent(onText, setThinking) {
  let pending = '', closing = '', content = '';
  const opening = ['<think>', '<thinking>', '<reasoning>'];
  function push(text, end = false) {
    pending += text;
    while (pending) {
      const tags = closing ? [closing] : opening;
      const next = pending.indexOf('<');
      if (next === 0) {
        const tag = tags.find(t => pending.slice(0, t.length).toLowerCase() === t);
        if (tag) {
          closing = closing ? '' : '</' + tag.slice(1);
          pending = pending.slice(tag.length);
          setThinking(Boolean(closing));
          continue;
        }
        if (!end && pending.length < 16 && tags.some(t => t.startsWith(pending.toLowerCase()))) return;
      }
      const length = next === -1 ? pending.length : next || 1;
      if (!closing) {
        setThinking(false);
        const part = pending.slice(0, length);
        content += part;
        onText(part);
      }
      pending = pending.slice(length);
    }
  }
  return { push, finish() { push('', true); setThinking(false); return content; } };
}

function chatReader(ctx, key) {
  return async (body, signal, invalid) => {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const publish = safePublisher(ctx, key);
    let thinking = false, complete = false, finished = false, format;
    let buffer = '', bytes = 0, outputBytes = 0;
    function setThinking(active) {
      if (thinking !== active) ctx.onActivity({ kind: active ? 'thinking' : 'thoughtEnd' });
      thinking = active;
    }
    const visible = publicContent(publish, setThinking);
    const parse = text => { try { return JSON.parse(text); } catch { throw invalid; } };
    function consume(line) {
      if (!line.startsWith('data:')) return;
      const data = line.slice(5).trim();
      if (!data) return;
      if (data === '[DONE]') { complete = true; return; }
      const item = parse(data);
      if (item?.error || !Array.isArray(item?.choices)) throw invalid;
      const choice = item.choices.find(entry => (entry?.index ?? 0) === 0);
      if (!choice) return;
      const delta = choice.delta;
      if (delta?.reasoning_content || delta?.reasoning || delta?.thinking) setThinking(true);
      const text = replyText(delta?.content);
      outputBytes += Buffer.byteLength(text);
      if (outputBytes > 512 * 1024) throw invalid;
      if (text) visible.push(text);
      if (choice.finish_reason === 'error') throw invalid;
      if (choice.finish_reason) finished = true;
    }
    const cancel = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      while (!complete) {
        signal.throwIfAborted();
        const { value, done } = await reader.read();
        signal.throwIfAborted();
        bytes += value?.byteLength ?? 0;
        if (bytes > 16 * 1024 * 1024) throw invalid;
        try { buffer += decoder.decode(value, { stream: !done }); } catch { throw invalid; }
        if (!format && buffer.trimStart()) format = buffer.trimStart().startsWith('{') ? 'json' : 'sse';
        if (format !== 'json') {
          const lines = buffer.split(/\r\n|\n|\r/);
          buffer = done ? '' : lines.pop();
          for (const line of lines) {
            signal.throwIfAborted();
            consume(line);
            if (complete) break;
          }
        }
        if (Buffer.byteLength(buffer) > 512 * 1024) throw invalid;
        if (done) break;
      }
      // A server may ignore stream:true and return the ordinary JSON response.
      // Do not replay a paid request just because its response wasn't SSE.
      if (format === 'json') {
        const payload = parse(buffer);
        if (payload?.error) throw invalid;
        visible.push(replyText(payload?.choices?.[0]?.message?.content));
      } else if (!complete && !finished) throw invalid;
      const content = visible.finish();
      publish('', true);
      return { choices: [{ message: { content } }] };
    } finally {
      signal.removeEventListener('abort', cancel);
      cancel();
      reader.releaseLock();
    }
  };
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
        const stream = typeof ctx.onActivity === 'function' && ['deepseek', 'glm', 'gala'].includes(id);
        const body = { model, messages: [{ role: 'system', content: contextualPrompt({ prompt: systemPrompt(label), guest: ctx.guest, allowSilence: ctx.allowSilence, instruction: ctx.instruction }) }, ...history, { role: 'user', content: prompt }], stream };
        const send = body => providerJson(fetchImpl, {
          baseUrl, apiKey, lookupMode, assertHost, endpoint: 'chat/completions', signal: ctx.signal, timeoutMs: 120_000, body,
          readStream: stream ? chatReader(ctx, apiKey) : undefined,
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
        const safeText = redactProviderKey(text, apiKey);
        const showFallback = downgraded && !(ctx.allowSilence && isSilentReply(safeText));
        yield {
          type: 'message', text: showFallback ? safeText + effortFallback : safeText, format: 'markdown', channelEpoch,
          ...(showFallback && { effortDefaulted: true }),
        };
      } catch (error) { yield failure(error, ctx.signal, label); }
    },
  };
}
