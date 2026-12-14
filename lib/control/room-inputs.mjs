import { dirname } from 'node:path';
import { requireWorkspaceRoot } from './policy/hardblock.mjs';
import { ControlError, modelPattern, requireProjectDirectory, pathKey } from './security.mjs';
import { defaultRoster, roomDefaults } from './templates.mjs';
import { effortsFor } from './models/catalog.mjs';

const HISTORY_MESSAGES = 24;
const HISTORY_CHARACTERS = 24_000;

const inputError = message => new ControlError(400, 'INVALID_INPUT', message);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function relayOptions(input, defaults, keys = Object.keys(roomDefaults)) {
  const options = {};
  for (const key of keys) {
    if (!Object.hasOwn(input, key) && !Object.hasOwn(defaults, key)) continue;
    const value = Object.hasOwn(input, key) ? input[key] : defaults[key];
    if (typeof roomDefaults[key] === 'boolean') {
      if (typeof value !== 'boolean') throw inputError('接力开关必须是布尔值');
    } else if (key === 'discussionMaxRounds') {
      if (!Number.isSafeInteger(value) || value < 1 || value > 6) throw inputError('讨论轮数上限必须在 1 到 6 之间');
    } else if (!Number.isSafeInteger(value) || value < (key === 'maxRelay' ? 1 : 0)
      || (key === 'maxRelay' && value > 10)) throw inputError('接力上限或日预算无效');
    options[key] = value;
  }
  return options;
}

export function writeOptions(input, defaults) {
  const allowMemberWrite = Object.hasOwn(input, 'allowMemberWrite') ? input.allowMemberWrite : defaults.allowMemberWrite ?? true;
  const approvalTier = Object.hasOwn(input, 'approvalTier') ? input.approvalTier : defaults.approvalTier ?? 'auto';
  if (typeof allowMemberWrite !== 'boolean') throw inputError('允许成员修改必须是布尔值');
  if (!['auto', 'full'].includes(approvalTier)) throw inputError('审批档位必须是 auto 或 full');
  if (!Object.hasOwn(input, 'authorizedRoots')) return { allowMemberWrite, approvalTier };
  if (!Array.isArray(input.authorizedRoots)) throw inputError('授权目录需要逐个选择');
  const roots = new Map();
  for (const entry of input.authorizedRoots) {
    const root = requireProjectDirectory(entry);
    if (dirname(root) === root || !requireWorkspaceRoot(root)) throw inputError('不能授权整个磁盘或受保护目录');
    roots.set(pathKey(root), root);
  }
  return { allowMemberWrite, approvalTier, authorizedRoots: [...roots.values()] };
}

export function roomRoster({ memberIds, chair }, supplied = {}, base = {}) {
  if (!isRecord(supplied) || Object.keys(supplied).some(id => !memberIds.includes(id))) throw inputError('席位配置无效');
  const defaults = defaultRoster(memberIds, chair);
  const roster = Object.fromEntries(memberIds.map(id => {
    const entry = Object.hasOwn(supplied, id) ? supplied[id] : base[id] ?? defaults[id];
    if (!isRecord(entry) || ![1, 2].includes(entry.tier)
      || Object.keys(entry).some(key => !['tier', 'alwaysReply', 'canDispatch', 'instruction'].includes(key))
      || ['alwaysReply', 'canDispatch'].some(key => Object.hasOwn(entry, key) && typeof entry[key] !== 'boolean')
      || (Object.hasOwn(entry, 'instruction') && typeof entry.instruction !== 'string')) throw inputError('席位配置无效');
    return [id, entry];
  }));
  if (roster[chair].tier !== 1 || roster[chair].alwaysReply !== true) throw inputError('总控必须是必回复的一级成员');
  return roster;
}

export function settingsRoster(ids, chair, members, minimum = 2) {
  const defaultMemberIds = ids.filter(id => members.has(id));
  for (const id of members.keys()) {
    if (defaultMemberIds.length >= minimum) break;
    if (!defaultMemberIds.includes(id)) defaultMemberIds.push(id);
  }
  const defaultChair = defaultMemberIds.includes(chair) ? chair : defaultMemberIds[0] ?? '';
  return { defaultMemberIds, defaultChair };
}

export function mergeOverrides(current, patch, members, providerStates, catalogSnapshot, globalOverrides) {
  if (!isRecord(patch)) throw inputError('成员默认配置无效');
  const overrides = { ...current };
  for (const [id, value] of Object.entries(patch)) {
    const member = members.get(id);
    if (!member) throw inputError('默认配置包含未登记的成员');
    if (!isRecord(value) || Object.keys(value).some(key => key !== 'model' && key !== 'effort')) throw inputError('成员默认配置无效');
    const { model = current[id]?.model ?? '', effort = current[id]?.effort ?? '' } = value;
    const entry = catalogSnapshot?.members?.[id];
    const models = entry?.models?.length ? entry.models : member.supportedModels;
    if (typeof model !== 'string' || (model !== '' && (!modelPattern.test(model)
      || (!member.allowCustomModel && !entry?.stale && !models.includes(model))))) throw inputError('模型名称无效');
    const mergedModel = model || globalOverrides?.[id]?.model;
    if (typeof effort !== 'string' || (effort !== '' && (id === 'gemini'
      || !effortsFor(member, mergedModel, providerStates?.[id]).includes(effort)))) {
      throw inputError('该成员不支持所选推理强度');
    }
    overrides[id] = { model, effort };
  }
  return overrides;
}

export function mergeRoomModels(current, patch, memberIds, members, providerStates, catalogSnapshot, globalOverrides, retained = []) {
  if (!isRecord(patch) || Object.keys(patch).some(id => !memberIds.includes(id))) {
    throw inputError('房间模型配置无效');
  }
  const activePatch = Object.fromEntries(Object.entries(patch).filter(([id]) => !retained.includes(id) || members.has(id)));
  const overrides = mergeOverrides(current, activePatch, members, providerStates, catalogSnapshot, globalOverrides);
  return Object.fromEntries(Object.entries(overrides).filter(([id, { model, effort }]) =>
    memberIds.includes(id) && (model !== '' || effort !== '')));
}

export function chatHistory(events, sourceSeq, memberId, members, before = sourceSeq - 1, labelUser = false) {
  const history = [];
  const consumed = new Set();
  let remaining = HISTORY_CHARACTERS;
  for (let i = before - 1; i >= 0 && history.length < HISTORY_MESSAGES; i--) {
    const message = events[i];
    if (message.type === 'interject-queue' && message.status === 'consumed') consumed.add(message.refSeq);
    if (message.seq === sourceSeq || message.type !== 'message' || message.kind !== 'chat' || message.partial
      || (message.queued && !consumed.has(message.seq)) || !['user', 'member'].includes(message.role)) continue;
    const ownReply = message.memberId === memberId;
    const label = message.memberLabel ?? members.get(message.memberId)?.label ?? message.memberId;
    const content = message.role === 'user' ? (labelUser ? `[用户]:\n${message.text}` : message.text)
      : ownReply ? message.text : `[房间成员 ${label} 回复]:\n${message.text}`;
    if (content.length > remaining) break;
    history.push({ role: ownReply ? 'assistant' : 'user', content, at: message.at,
      ...(message.channelEpoch === undefined ? {} : { channelEpoch: message.channelEpoch }) });
    remaining -= content.length;
  }
  return history.reverse();
}

export function providerState(member) {
  if (member?.accessType === 'api') return { model: member.defaultModel, modelEfforts: member.modelEfforts };
}

export function roomProviderStates(members) {
  return Object.fromEntries([...members].map(([id, value]) => [id, providerState(value.publicMember)]));
}
