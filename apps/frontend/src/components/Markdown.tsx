import { Check, Copy } from 'lucide-react'
import { Fragment, memo, useMemo, useState, type ReactNode } from 'react'
import { marked, type Token, type Tokens } from 'marked'

export function CopyText({ text, title = 'Kopieren' }: { text: string; title?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'error'>('idle')
  return <button type="button" className="button icon-button" title={title}
    aria-label={state === 'copied' ? 'Kopiert' : state === 'error' ? 'Kopieren fehlgeschlagen' : title}
    onClick={async () => {
      try { await navigator.clipboard.writeText(text); setState('copied') } catch { setState('error') }
    }}>
    {state === 'copied' ? <Check size={16} aria-hidden /> : <Copy size={16} aria-hidden />}
    {state === 'error' && <span role="status">Kopieren fehlgeschlagen</span>}
  </button>
}

function safeHref(raw: string) {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch { return null }
}

function render(tokens: Token[], depth = 0): ReactNode {
  if (depth >= 32) return tokens.map((token) => token.raw).join('')
  const sub = (children: Token[]) => render(children, depth + 1)
  return tokens.map((token, index) => {
    let content: ReactNode
    switch (token.type) {
      case 'space': return null
      case 'paragraph': content = <p>{sub((token as Tokens.Paragraph).tokens)}</p>; break
      case 'text': {
        const node = token as Tokens.Text
        content = node.tokens ? sub(node.tokens) : node.text
        break
      }
      case 'escape': content = (token as Tokens.Escape).text; break
      case 'html': return null
      case 'strong': content = <strong>{sub((token as Tokens.Strong).tokens)}</strong>; break
      case 'em': content = <em>{sub((token as Tokens.Em).tokens)}</em>; break
      case 'del': content = <del>{sub((token as Tokens.Del).tokens)}</del>; break
      case 'link': {
        const { href, tokens: label } = token as Tokens.Link
        const safe = safeHref(href)
        content = safe ? <a href={safe} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">{sub(label)}</a> : sub(label)
        break
      }
      case 'image': content = (token as Tokens.Image).text; break
      case 'heading': {
        const { depth: level, tokens: heading } = token as Tokens.Heading
        const Heading = level <= 2 ? 'h2' : level === 3 ? 'h3' : 'h4'
        content = <Heading>{sub(heading)}</Heading>
        break
      }
      case 'code': {
        const { text, lang } = token as Tokens.Code
        content = <div className="code-block"><div className="code-header"><span>{lang?.split(/\s/)[0] || 'Code'}</span>
          <CopyText text={text} title="Code kopieren" /></div><pre tabIndex={0}><code>{text}</code></pre></div>
        break
      }
      case 'codespan': content = <code>{(token as Tokens.Codespan).text}</code>; break
      case 'blockquote': content = <blockquote>{sub((token as Tokens.Blockquote).tokens)}</blockquote>; break
      case 'list': {
        const value = token as Tokens.List
        const List = value.ordered ? 'ol' : 'ul'
        content = <List start={typeof value.start === 'number' ? value.start : undefined}>{value.items.map((item, i) => <li key={i}>
          {item.task && <input type="checkbox" aria-label={item.checked ? 'Erledigt' : 'Offen'} checked={Boolean(item.checked)} disabled />}
          {sub(item.tokens)}
        </li>)}</List>
        break
      }
      case 'table': {
        const { header, rows } = token as Tokens.Table
        content = <div className="markdown-table" tabIndex={0}><table><thead><tr>{header.map((cell, i) =>
          <th key={i} scope="col">{sub(cell.tokens)}</th>)}</tr></thead><tbody>{rows.map((row, i) =>
          <tr key={i}>{row.map((cell, j) => <td key={j}>{sub(cell.tokens)}</td>)}</tr>)}</tbody></table></div>
        break
      }
      case 'hr': content = <hr />; break
      case 'br': content = <br />; break
      case 'checkbox': return null
      default: content = token.raw
    }
    return <Fragment key={index}>{content}</Fragment>
  })
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const content = useMemo(() => {
    try { return render(marked.lexer(text, { gfm: true })) } catch { return text }
  }, [text])
  return <div className="markdown">{content}</div>
})
