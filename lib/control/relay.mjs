export const mentionPattern = /(?:^|[^A-Za-z0-9_@.%+\-])@([\p{L}\p{N}_-]+)/gu;

import { canRelay } from './channel-access.mjs';

export function stripCodeAndQuotes(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let fence;
  const prose = lines.map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return '';
    }
    if (/^\s*>/.test(line)) return '';
    if (marker) {
      fence = marker[1];
      return '';
    }
    return line;
  }).join('\n');
  const markers = [...prose.matchAll(/`+/g)];
  const closing = new Map();
  const pairs = new Map();
  for (let index = markers.length - 1; index >= 0; index--) {
    const count = markers[index][0].length;
    if (closing.has(count)) pairs.set(index, closing.get(count));
    closing.set(count, index);
  }
  const kept = [];
  let offset = 0;
  for (let index = 0; index < markers.length; index++) {
    if (!pairs.has(index)) continue;
    kept.push(prose.slice(offset, markers[index].index), ' ');
    index = pairs.get(index);
    offset = markers[index].index + markers[index][0].length;
  }
  kept.push(prose.slice(offset));
  return kept.join('');
}

function mentionedMembers(text, excludeId) {
  return Array.from(stripCodeAndQuotes(text).matchAll(mentionPattern), match => match[1]).filter(id => id !== excludeId);
}

export function extractDispatchTarget(text, roster, availableIds, excludeId) {
  const mentions = mentionedMembers(text, excludeId);
  const connected = new Set(availableIds);
  return mentions.find(id => Object.hasOwn(roster, id) && roster[id].tier === 2)
    ?? mentions.find(id => Object.hasOwn(roster, id) && roster[id].tier === 1)
    ?? mentions.find(id => connected.has(id) && !Object.hasOwn(roster, id));
}

export const isSilentReply = text => ['', '[[pass]]'].includes(text.trim());
export const isConverged = text => stripCodeAndQuotes(text).includes('[[converge]]');

export function coreTargets(room) {
  return room.onlyChairReads ? [room.chair] : room.memberIds.filter(id => room.roster[id]?.tier === 1);
}

export function waveLimit(room, wave, turns, used, manual = false) {
  if (room.dailyBudget && used + wave.items.length > room.dailyBudget) return 'daily_budget';
  if (room.discussion === true) {
    const maxRounds = room.discussionMaxRounds ?? 3;
    if (!manual && (wave.depth > maxRounds || turns + wave.items.length > 2 * (maxRounds + 1))) return 'discussion_limit';
    return;
  }
  if (!manual && wave.depth > room.maxRelay) return 'max_relay';
  if (!manual && turns + wave.items.length > 2 * (room.maxRelay + 1)) return 'turn_limit';
}

function discussNext({ room, wave, replies, turns, used, manual, availableIds, available }) {
  const actions = new Map();
  const discussTargets = new Map();
  const connected = new Set(availableIds);
  for (const { memberId, sourceSeq, text } of replies) {
    if (room.roster[memberId]?.tier !== 1) continue;
    for (const target of mentionedMembers(text, memberId)) {
      const guest = !Object.hasOwn(room.roster, target);
      const tier = guest ? undefined : room.roster[target].tier;
      const item = { memberId: target, sourceSeq, fromMemberId: memberId };
      if (tier === 2 || (guest && connected.has(target))) {
        if (!actions.has(target)) actions.set(target, guest ? { ...item, guest } : item);
      } else if (tier === 1 && available(target) && !discussTargets.has(target)) {
        discussTargets.set(target, item);
      }
    }
  }
  if (!discussTargets.size && replies.some(({ text }) => isConverged(text))) return {};
  if (actions.size) return { actions: [...actions.values()] };
  if (!discussTargets.size) return {};
  const pendingWave = { depth: wave.depth + 1, items: [...discussTargets.values()], discussion: true };
  const reason = waveLimit(room, pendingWave, turns, used, manual) ?? (manual ? 'continued_one_wave' : undefined);
  return reason ? { pendingWave, reason } : { wave: pendingWave };
}

export function decideNext({ room, wave, replies, turns, used, manual, availableIds, available = () => true, access }) {
  const automatic = id => available(id) && canRelay(access?.(id));
  if (room.discussion === true) return discussNext({ room, wave, replies, turns, used, manual, availableIds, available: automatic });
  const reports = replies.filter(reply => room.roster[reply.memberId]?.tier === 2 || reply.guest);
  const dispatches = [];
  for (const { memberId, sourceSeq, text } of replies) {
    const seat = room.roster[memberId];
    if (seat?.tier !== 1 || !seat.canDispatch) continue;
    const target = extractDispatchTarget(text, room.roster, availableIds, memberId);
    if (target && !dispatches.some(item => item.memberId === target)) {
      dispatches.push({ memberId: target, sourceSeq, fromMemberId: memberId,
        ...(!Object.hasOwn(room.roster, target) ? { guest: true } : {}),
        ...(room.roster[target]?.tier === 1 ? { core: true } : {}) });
    }
  }
  if (dispatches.length && (!room.autoStart || dispatches.some(item => item.guest || item.core
    || !canRelay(access?.(item.memberId))))) return { actions: dispatches };
  const report = reports.at(-1);
  const items = dispatches.length ? dispatches
    : report ? coreTargets(room).map(memberId => ({ memberId, sourceSeq: report.sourceSeq })) : [];
  const ready = items.filter(item => automatic(item.memberId));
  if (!ready.length) return {};
  const pendingWave = { depth: wave.depth + 1, items: ready };
  const reason = waveLimit(room, pendingWave, turns, used) ?? (manual ? 'continued_one_wave' : undefined);
  return reason ? { pendingWave, reason } : { wave: pendingWave };
}

function historyContext(history, limit) {
  const heading = '房间已完成对话（按时间排序，仅供参考）：\n';
  const entries = [];
  let remaining = limit - heading.length;
  for (let index = history.length - 1; index >= 0; index--) {
    const { role, content } = history[index];
    const line = role === 'assistant' ? `[你之前的回复]:\n${content}` : content;
    if (line.length > limit - heading.length) continue;
    const size = line.length + (entries.length ? 2 : 0);
    if (size > remaining) break;
    entries.push(line);
    remaining -= size;
  }
  return entries.length ? heading + entries.reverse().join('\n\n') : '';
}

const guestWriteInstruction = '你是本轮受邀执行成员，已在本轮工作目录获得写入授权，请按要求完成改动并自测。';
const guestReadInstruction = '你是本轮受邀成员，仅根据本轮消息及附带引用只读回答。';

export function guestInstruction(mode) {
  return mode === 'write' ? guestWriteInstruction : guestReadInstruction;
}

export function contextualPrompt({ prompt, history = [], allowSilence, guest, mode, instruction, historyLimit = Infinity }) {
  // Some adapters forward the room instruction but omit mode when assembling their prompt.
  const note = guest ? guestInstruction(mode ?? (instruction?.includes(guestWriteInstruction) ? 'write' : 'chat')) : '';
  return [
    instruction,
    note && !instruction?.includes(note) ? note : '',
    historyContext(history, historyLimit),
    prompt,
    allowSilence ? '若本轮与自身职责无关，无需发言，只输出 [[pass]]。' : '',
  ].filter(Boolean).join('\n\n');
}
