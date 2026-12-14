import { ControlError } from './security.mjs';

const file = 'channel-access.json';
// Existing seats already authorize their room's configured handoffs. New diagnostics
// that actually send a message require separate opt-in, even for a full room.
const defaults = Object.freeze({ install: true, connect: false, models: true, autoCall: true, relay: true });
export const accessFields = Object.keys(defaults);
const invalid = () => new ControlError(400, 'INVALID_CHANNEL_ACCESS', '渠道授权必须是有效的开关');
function valid(entry) {
  return entry && typeof entry === 'object' && !Array.isArray(entry)
    && Object.entries(entry).every(([key, value]) => accessFields.includes(key) && typeof value === 'boolean');
}

export function channelAccessStore(store) {
  function read() {
    const data = store.config(file, { schema: 1, entries: {} }, { initialize: false });
    if (data?.schema !== 1 || !data.entries || typeof data.entries !== 'object' || Array.isArray(data.entries)
      || !Object.values(data.entries).every(valid)) {
      throw new ControlError(503, 'CHANNEL_ACCESS_CORRUPTED', '渠道授权配置异常，请检查后重试');
    }
    return data;
  }
  function get(id, data = read()) {
    return { ...defaults, ...(Object.hasOwn(data.entries, id) && data.entries[id]) };
  }
  function update(id, patch) {
    if (!valid(patch) || !Object.keys(patch).length) throw invalid();
    const data = read();
    const next = { ...get(id, data), ...patch };
    store.saveConfig(file, { schema: 1, entries: { ...data.entries, [id]: next } });
    return next;
  }
  return { read, get, update };
}

export function companyCodexPaused() {
  return process.env.AGENT_WORKBENCH_ENABLE_COMPANY_CODEX !== '1';
}

export function pausedModel(model) {
  return companyCodexPaused() && /^ccs-gala\//i.test(model?.trim() ?? '');
}

export function channelClosed(member, gates) {
  return member.origin === 'builtin' && Boolean(member.channel
    && (gates.status !== 'ok' || gates.channels?.[member.channel] !== true));
}

export function canRelay(access) {
  return access?.autoCall !== false && access?.relay !== false;
}
