export const roomDefaults = {
  autoStart: false, onlyChairReads: true, maxRelay: 3, dailyBudget: 60, autoReview: true, autoMerge: false,
  discussion: false, discussionMaxRounds: 3,
};

export function defaultRoster(memberIds, chair) {
  return Object.fromEntries(memberIds.map(id => [id, {
    tier: 1, ...(id === chair ? { alwaysReply: true, canDispatch: true } : {}),
  }]));
}

const chairSeat = { tier: 1, alwaysReply: true, canDispatch: true, instruction: '总控' };
const adviser = { tier: 1, alwaysReply: false, canDispatch: true, instruction: '方案及架构顾问' };
const presets = [
  ['teamily-v1', 'Teamily 协作房', {
    gemini: chairSeat,
    'claude-me': adviser,
    glm: { tier: 1, alwaysReply: false, canDispatch: false, instruction: '产品及辅助参谋' },
    'codex-me': { tier: 2, canDispatch: false, instruction: '搬砖执行席' },
  }],
  ['light-discuss', '轻量讨论房', { gemini: chairSeat, 'claude-me': adviser }],
  ['review-room', '评审房', {
    'claude-me': chairSeat,
    'codex-me': { tier: 1, alwaysReply: false, canDispatch: false, instruction: '按需评审' },
  }],
];

export function resolveTemplate(templateId, members) {
  const preset = presets.find(([id]) => id === templateId);
  if (!preset) return undefined;
  const [, title, seats] = preset;
  const memberIds = Object.keys(seats).filter(id => members.has(id));
  const chair = memberIds.find(id => seats[id].tier === 1);
  if (!chair) return undefined;
  const roster = Object.fromEntries(memberIds.map(id => [id, {
    ...seats[id], ...(id === chair ? { alwaysReply: true, canDispatch: true } : {}),
  }]));
  return { ...roomDefaults, onlyChairReads: false, id: templateId, title, memberIds, chair, roster };
}

export const listTemplates = members => presets.map(([id]) => resolveTemplate(id, members)).filter(Boolean);
