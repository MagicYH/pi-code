/**
 * Pure helpers that turn a child's messages and usage into text. No process spawning,
 * no pi API, no state.
 */

import type { Message } from '@earendil-works/pi-ai'

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString()
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`
  if (count < 1000000) return `${Math.round(count / 1000)}k`
  return `${(count / 1000000).toFixed(1)}M`
}

export function getFinalOutput(messages: Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'assistant') {
      // The complete text of the last assistant message: a message can carry more than one
      // text part, and taking only the first diverged from the background parser.
      const parts = msg.content.filter((part) => part.type === 'text').map((part) => part.text)
      if (parts.length > 0) return parts.join('\n')
    }
  }
  return ''
}
