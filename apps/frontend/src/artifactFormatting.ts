import type { ArtifactContent } from '@ai-harness/shared'

export function contentText(content: ArtifactContent) {
  if ('text' in content) return content.text
  if (content.kind === 'IMAGE') return 'PNG · ' + content.width + ' × ' + content.height
  if (content.kind === 'LIST') return content.items.join('\n')
  return [content.columns, ...content.rows].map((row) => row.join('\t')).join('\n')
}

export function csvCell(value: string) {
  const first = [...value].find((letter) => letter.charCodeAt(0) > 31 && !/\s/u.test(letter))
  const safe = (first && '=+-@＝＋－＠'.includes(first)) || /^[\t\r\n]/.test(value) ? "'" + value : value
  return '"' + safe.replaceAll('"', '""') + '"'
}
