/**
 * Finding FormRec share links in a Jira issue: the description and the comments are Atlassian Document Format (ADF)
 * trees, so links live in link marks (attrs.href), smart links (inlineCard and blockCard attrs.url) and plain text.
 * No imports: the panel and the tests both load this file.
 */
const LINK = /https?:\/\/[^\s<>()[\]"'`]+?\/e\/[A-Za-z0-9_-]{22}(?:[?#][^\s<>()[\]"'`]*)?|https?:\/\/[^\s<>()[\]"'`]+?\/v\/[A-Za-z0-9_-]{22}(?:[?#][^\s<>()[\]"'`]*)?/g

/** Every string worth scanning in an ADF node. */
export function adfStrings(node, out = []) {
  if (node === null || typeof node !== 'object') return out
  if (typeof node.text === 'string') out.push(node.text)
  const attrs = node.attrs
  if (attrs && typeof attrs.url === 'string') out.push(attrs.url)
  if (Array.isArray(node.marks)) {
    for (const mark of node.marks) if (mark?.type === 'link' && typeof mark.attrs?.href === 'string') out.push(mark.attrs.href)
  }
  if (Array.isArray(node.content)) for (const child of node.content) adfStrings(child, out)
  return out
}

/** The share links in a list of strings: { id, view, embed } by share id, first seen first. */
export function shareLinks(strings) {
  const seen = new Map()
  for (const text of strings) {
    for (const m of String(text).matchAll(LINK)) {
      let url
      try {
        url = new URL(m[0].replace(/[.,;:!?]+$/, ''))
      } catch {
        continue
      }
      const id = /\/[ve]\/([A-Za-z0-9_-]{22})$/.exec(url.pathname)?.[1]
      if (!id || seen.has(id)) continue
      const embed = new URL(url.origin + '/e/' + id)
      const t = url.searchParams.get('t')
      if (t) embed.searchParams.set('t', t)
      seen.set(id, { id, view: url.origin + '/v/' + id, embed: embed.toString() })
    }
  }
  return [...seen.values()]
}

/** The share links of an issue's REST bodies: issue.fields.description and comments.comments[].body. */
export function linksInIssue(issue, comments) {
  const strings = adfStrings(issue?.fields?.description)
  for (const c of comments?.comments ?? []) adfStrings(c?.body, strings)
  return shareLinks(strings)
}
