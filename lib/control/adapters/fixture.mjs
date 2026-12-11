import { setTimeout as delay } from 'node:timers/promises';

export function fixtureAdapter(id, { status = 'ready', detail, delayMs = 20, respond } = {}) {
  return {
    async probe() { return { status, detail }; },
    async *dispatch(ctx) {
      await delay(delayMs, undefined, { signal: ctx.signal });
      const text = respond ? await respond(ctx) : `已收到：${ctx.prompt}`;
      yield { type: 'message', text, format: 'markdown' };
      yield { type: 'session', nativeSessionId: `fixture-${id}` };
    },
    auditArgs: ['fixture', id],
  };
}
