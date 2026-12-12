import { randomUUID } from 'node:crypto';

// In-flight snapshots have no event cursor and never enter the prompt or relay queue.
export function subscribeActivity(state, subscriber, write) {
  subscriber.activity = data => write('activity', data);
  state.subscribers.add(subscriber);
  for (const snapshot of state.live?.values() ?? []) subscriber.activity(snapshot);
}

function safeDetail(value) {
  if (typeof value !== 'string') return undefined;
  if (/authorization|bearer\s|password|passwd|secret|token|api[-_]?key|private key|sk-[\w-]{8}|gh[pousr]_|AKIA|:\/\/[^/\s]+@/i.test(value)) {
    return '含敏感字段，已隐藏';
  }
  return value.length <= 2000 ? value : value.slice(0, 2000) + '…（已截断）';
}

export function createActivity(state, memberId, started, elapsed, signal) {
  const runId = randomUUID();
  const steps = [];
  let closed = false, timer, memberLabel, separate = true, thinking, size = 0;
  const tools = new Map();
  const snapshot = { runId, memberId, startedAt: new Date(started).toISOString(), steps };
  const publish = () => {
    clearTimeout(timer);
    timer = undefined;
    if (closed) return;
    state.live ??= new Map();
    state.live.set(runId, snapshot);
    for (const sub of state.subscribers) sub.activity?.(snapshot);
  };
  const endThought = () => {
    if (thinking) thinking.endMs = elapsed();
    thinking = undefined;
  };
  function onActivity({ kind, text, id, label, detail, failed }) {
    if (closed || signal.aborted) return;
    if (kind !== 'thinking') endThought();
    const elapsedMs = elapsed();
    if (kind === 'text') {
      if (typeof text !== 'string' || !text) return;
      if (separate || steps.at(-1)?.kind !== 'text') steps.push({ kind, elapsedMs, text: '' });
      separate = false;
      const step = steps.at(-1);
      step.text += text;
      size += text.length;
      if (step.text.length > 48000) {
        size -= step.text.length - 46000;
        step.text = '…' + step.text.slice(-45999);
      }
      if (step.text.length <= 12 && '[[pass]]'.startsWith(step.text.trim())) return;
    } else if (kind === 'break') {
      separate = true;
      if (!steps.length) return;
    } else if (kind === 'thinking') {
      if (thinking) return;
      thinking = { kind, elapsedMs };
      steps.push(thinking);
    } else if (kind === 'tool' || kind === 'toolEnd') {
      if (id == null) return;
      const key = String(id).slice(0, 160);
      let step = tools.get(key);
      if (!step) {
        step = { kind: 'tool', id: key, elapsedMs, label: '工具调用' };
        steps.push(step);
        tools.set(key, step);
      }
      if (label) step.label = safeDetail(label)?.slice(0, 120) || '工具调用';
      if (detail) step.detail = safeDetail(detail);
      if (kind === 'toolEnd') {
        step.endMs = elapsedMs;
        step.failed = Boolean(failed);
      }
    } else if (kind !== 'thoughtEnd') return;
    // Bound the live preview independently of the complete, durable reply.
    while (steps.length > 100 || size > 64000) {
      const oldest = steps.shift();
      size -= oldest.text?.length ?? 0;
      if (oldest.kind === 'tool') tools.delete(oldest.id);
    }
    if (kind !== 'text' || !state.live?.has(runId)) publish();
    else timer ??= setTimeout(publish, 65);
  }

  function message(event, fields) {
    endThought();
    if (timer) publish();
    const history = steps.filter(step => step.kind !== 'text' || step.text.trim());
    const last = history.findLast(step => step.kind === 'text');
    const combined = history.filter(step => step.kind === 'text').map(step => step.text).join('');
    let text = event.text;
    // Codex and Gemini may concatenate separate public utterances in the terminal message.
    // Keep prior utterances in the trace; do not put them into the next agent's prompt.
    const aggregate = last && combined.trim() === text.trim();
    if (last && (aggregate || last.text.trim() === text.trim() ||
      (event.effortDefaulted && text.startsWith(last.text)) ||
      (last.text.startsWith('…') && text.endsWith(last.text.slice(1))))) {
      if (aggregate && last.text !== combined) text = last.text;
      history.splice(history.indexOf(last), 1);
    }
    return {
      type: 'message', role: 'member', memberId, kind: 'chat', text, format: event.format,
      memberLabel, partial: event.partial, channelEpoch: event.channelEpoch, elapsedMs: elapsed(),
      ...(steps.length && { runId, steps: history }), ...fields,
    };
  }
  function close() {
    closed = true;
    clearTimeout(timer);
    if (!state.live?.delete(runId)) return;
    for (const sub of state.subscribers) sub.activity?.({ ...snapshot, steps: [], closed: true });
  }
  return { onActivity, message, close, label(value) { memberLabel = snapshot.memberLabel = value; } };
}
