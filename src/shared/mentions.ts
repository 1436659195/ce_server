export function extractGroupTextMentions(
  text: string,
  members: Array<{ memberId: string; name?: string; botId?: string; human?: boolean; guest?: boolean }>,
): { memberIds: string[]; botIds: string[]; all: boolean } {
  if (!text || !text.includes('@')) return { memberIds: [], botIds: [], all: false }
  const memberIds = new Set<string>()
  const botIds = new Set<string>()
  let all = false

  const candidates = members
    .filter(m => !(m.human && m.guest) && typeof m.name === 'string' && m.name.trim().length > 0)
    .map(m => ({ ...m, cleanName: m.name!.trim() }))
    .sort((a, b) => b.cleanName.length - a.cleanName.length)

  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '@') continue
    if (i > 0 && /[A-Za-z0-9._-]/.test(text[i - 1]!)) continue
    const rest = text.slice(i + 1)
    if (/^(?:所有人|all)(?=$|[\s,，。！？!?:：;；、)）\]】])/i.test(rest)) {
      all = true
      continue
    }
    for (const m of candidates) {
      if (!rest.startsWith(m.cleanName)) continue
      const after = rest[m.cleanName.length]
      const endsAscii = /[A-Za-z0-9_]$/.test(m.cleanName)
      if (endsAscii && after !== undefined && /[A-Za-z0-9_-]/.test(after)) continue
      memberIds.add(m.memberId)
      if (!m.human && m.botId) botIds.add(m.botId)
      i += m.cleanName.length
      break
    }
  }

  return { memberIds: [...memberIds], botIds: [...botIds].sort(), all }
}
