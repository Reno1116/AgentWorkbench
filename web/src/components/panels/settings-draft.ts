import type { MemberOverride, MemberProfilePatch, RoomRoster, Settings, SettingsFields } from '../../types'

export type SettingsDraft = {
  roster: RoomRoster
  overrides: Record<string, MemberOverride>
  profiles: Record<string, MemberProfilePatch>
  switches: { autoStart: boolean; onlyChairReads: boolean }
  dailyBudget: string
}

function profileName(name: string | null | undefined) {
  return typeof name === 'string' && !/\p{Cc}/u.test(name) ? name.trim() : name ?? ''
}

export function settingsDraftKey(settings: Settings, draft?: SettingsDraft) {
  const overrides = { ...settings.memberOverrides, ...draft?.overrides }
  const profiles = { ...settings.memberProfiles }
  for (const [id, patch] of Object.entries(draft?.profiles ?? {})) profiles[id] = { ...profiles[id], ...patch } as typeof profiles[string]
  return JSON.stringify([
    draft?.roster.memberIds ?? settings.defaultMemberIds,
    draft?.roster.chair ?? settings.defaultChair,
    draft?.switches.autoStart ?? settings.autoStart ?? false,
    draft?.switches.onlyChairReads ?? settings.onlyChairReads ?? false,
    draft ? draft.dailyBudget.trim() === '' ? '' : Number(draft.dailyBudget) : settings.dailyBudget ?? 60,
    Object.keys(overrides).sort().flatMap(id => {
      const { model = '', effort = '' } = overrides[id]
      return model || effort ? [[id, model, effort]] : []
    }),
    Object.keys(profiles).sort().flatMap(id => {
      const name = profileName(profiles[id]?.name), avatar = profiles[id]?.avatar ?? ''
      return name || avatar ? [[id, name, avatar]] : []
    }),
  ])
}

export function settingsDraftError(draft: SettingsDraft, roster: RoomRoster) {
  const budget = Number(draft.dailyBudget)
  if (!draft.dailyBudget.trim() || !Number.isSafeInteger(budget) || budget < 0) return '调用上限请输入 0 或正整数'
  if (roster.memberIds.length < 2) return '请至少选择两位默认同台成员'
  return ''
}

export function settingsDraftPayload(draft: SettingsDraft, roster: RoomRoster, activeIds: Set<string>): Partial<SettingsFields> {
  return {
    defaultMemberIds: roster.memberIds, defaultChair: roster.chair,
    memberOverrides: Object.fromEntries(Object.entries(draft.overrides).filter(([id]) => activeIds.has(id))),
    ...draft.switches, dailyBudget: Number(draft.dailyBudget), memberProfiles: Object.fromEntries(
      Object.entries(draft.profiles).filter(([id]) => activeIds.has(id)).map(([id, profile]) => [id, {
        ...profile, ...(typeof profile.name === 'string' && !/\p{Cc}/u.test(profile.name) && { name: profile.name.trim() }),
      }]),
    ),
  }
}
