import { control, mutation } from '../api'
import type { ChannelAccess } from '../types'

export const saveChannelAccess = (id: string, token: string, patch: Partial<ChannelAccess>) =>
  mutation<{ access: ChannelAccess }>(`${control}/members/${id}/access`, token, patch, 'PATCH')

export const checkChannel = (id: string, token: string, check: 'install' | 'connect') =>
  mutation<{ ok: boolean; latencyMs?: number }>(`${control}/members/${id}/${check}`, token, {})
