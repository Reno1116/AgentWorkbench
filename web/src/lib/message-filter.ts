import type { ChatMessage } from '../types'

export function collapseDispatchLines<T extends Pick<ChatMessage, 'id' | 'role' | 'routed' | 'replyTo'> & { kind?: string }>(messages: readonly T[]): T[] {
  const announced = new Set(messages.filter(message => message.role === 'user' && message.routed?.length).map(message => message.id))
  return messages.filter(message => !(message.role === 'system' && message.kind === 'dispatch'
    && message.replyTo && announced.has(message.replyTo)))
}
