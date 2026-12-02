export interface RouterReplySource { worker?: boolean; files?: boolean }
export type RouterReplyFormat = 'plain' | 'markdown'

const RAW_REPLY_LIMIT = 8000

/** Keep the plain bubble free of Markdown constructs, while allowing ordinary punctuation. */
function hasMarkdown(text: string): boolean {
  return /(^|\n) {0,3}(?:#{1,6}\s|>\s?|[-+*]\s|\d+[.)]\s|`{3,}|~{3,}|(?:[-*_]\s*){3,}$)/m.test(text)
    || /!?\[[^\]\n]*\]\([^\n]*\)|!?\[[^\]\n]*\]\[[^\]\n]*\]/.test(text)
    || /(^|\n) {0,3}\[[^\]\n]+\]:\s*\S/.test(text)
    || /(`+)[^`\n]+\1|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~/.test(text)
    || /(^|[\s(])\*[^*\n]+\*(?=$|[\s).,，。！!？?])|(^|[\s(])_[^_\n]+_(?=$|[\s).,，。！!？?])/.test(text)
    || /<(?:https?:\/\/|[\w.+-]+@)[^>]+>|<\/?[a-z][^>]*>/i.test(text)
    || /(^|\n)[^\n]+\n {0,3}(?:={3,}|-{3,})\s*(?:\n|$)|(^|\n)\s*\|?\s*:?-{3,}:?\s*\|/.test(text)
}

/** Source flags come from the bound host result, never from model assertions. */
export function validateRouterReply(bubbles: string[], source: RouterReplySource = {}): RouterReplyFormat {
  if (!Array.isArray(bubbles) || bubbles.length > 3) throw new Error('每轮最多3个气泡')
  if (bubbles.some(text => typeof text !== 'string' || !text.trim())) throw new Error('回复不能为空')
  const text = bubbles.map(value => value.trim()).join('')
  if (text.length > RAW_REPLY_LIMIT) throw new Error('回复原文过长，请改为成果附件')
  if (source.files) {
    if (hasMarkdown(text)) throw new Error('本轮只允许纯文本气泡，不能使用Markdown格式')
    return 'plain'
  }
  return source.worker || hasMarkdown(text) ? 'markdown' : 'plain'
}
