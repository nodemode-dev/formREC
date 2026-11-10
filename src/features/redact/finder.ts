/**
 * What looks secret in a piece of text: email addresses, card numbers (13 to 19 digits passing the Luhn check), phone
 * numbers, and keys and tokens (known prefixes, JSON web tokens, and long random-looking strings by entropy).
 *
 * The finder is plain JavaScript kept as a string (FINDER_SOURCE) because it runs in two places from one source: here
 * on the server (transcripts, captions, AI outputs, the words an OCR read from a frame) and inside the toured page
 * (src/runner/redact.ts injects the same text), where nothing can be imported. It returns positions and kinds only; the
 * callers decide what to do with a position, and none of them keeps the text it matched.
 */

export type FindingKind = 'email' | 'card' | 'phone' | 'key'
export const FINDING_KINDS: readonly FindingKind[] = ['email', 'card', 'phone', 'key']

/** One match: [start, end) in the text it was found in. */
export interface Match {
  kind: FindingKind
  start: number
  end: number
}

export interface FindOptions {
  /** Find phone numbers (default true). The page redactor turns this off: page numbers and prices are not phones. */
  phones?: boolean
  /** Find emails said aloud, "name at example dot com" (default false). */
  spoken?: boolean
}

export const FINDER_SOURCE = String.raw`
function formrecLuhn(digits) {
  var sum = 0, alt = false
  for (var i = digits.length - 1; i >= 0; i--) {
    var n = digits.charCodeAt(i) - 48
    if (alt) { n *= 2; if (n > 9) n -= 9 }
    sum += n
    alt = !alt
  }
  return sum % 10 === 0
}
function formrecEntropy(s) {
  var counts = {}, n = s.length, e = 0
  for (var i = 0; i < n; i++) counts[s[i]] = (counts[s[i]] || 0) + 1
  for (var k in counts) { var p = counts[k] / n; e -= p * Math.log2(p) }
  return e
}
var FORMREC_KEY_PREFIX = /^(?:sk[-_][A-Za-z0-9_-]{12,}|[spr]k_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|A(?:KIA|SIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|hf_[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|(?:Bearer|bearer)\s+[A-Za-z0-9._~+/=-]{20,})$/
var FORMREC_KEY_START = /^(?:sk[-_]|[spr]k_(?:live|test)_|gh[pousr]_|github_pat_|xox[abprs]-|AKIA|ASIA|AIza|glpat-|npm_|hf_|SG\.|eyJ[A-Za-z0-9_-]{6,}\.)/
function formrecIsKey(token) {
  if (FORMREC_KEY_PREFIX.test(token)) return true
  if (token.length < 24 || token.length > 400) return false
  if (!/^[A-Za-z0-9_+\/=-]+$/.test(token)) return false
  if (!/[0-9]/.test(token) || !/[A-Za-z]/.test(token)) return false
  if (/^[0-9a-f]{40}$/.test(token)) return false
  if (/^(?:[a-z]+[-_])+[a-z]+$/.test(token)) return false
  var classes = (/[a-z]/.test(token) ? 1 : 0) + (/[A-Z]/.test(token) ? 1 : 0) + (/[0-9]/.test(token) ? 1 : 0)
  return classes >= 2 && formrecEntropy(token) >= 3.7
}
function formrecFind(text, options) {
  var phones = !options || options.phones !== false
  var spoken = !!(options && options.spoken)
  var found = [], m, re
  re = /(?:Bearer|bearer)\s+[A-Za-z0-9._~+\/=-]{20,}|[A-Za-z0-9_+\/=.-]{16,}/g
  while ((m = re.exec(text))) {
    var token = m[0].replace(/[.,;:)\]]+$/, '')
    if (formrecIsKey(token)) found.push({ kind: 'key', start: m.index, end: m.index + token.length })
  }
  re = /(?<![\w.%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g
  while ((m = re.exec(text))) found.push({ kind: 'email', start: m.index, end: m.index + m[0].length })
  if (spoken) {
    re = /\b[a-z0-9][a-z0-9._-]{1,40} at [a-z0-9][a-z0-9-]{1,40}(?: dot [a-z0-9-]{2,24}){1,3}\b/gi
    while ((m = re.exec(text))) found.push({ kind: 'email', start: m.index, end: m.index + m[0].length })
  }
  re = /(?<![\d])\d(?:[ -]?\d){12,18}(?![\d])/g
  while ((m = re.exec(text))) {
    var digits = m[0].replace(/\D/g, '')
    if (digits.length >= 13 && digits.length <= 19 && formrecLuhn(digits)) found.push({ kind: 'card', start: m.index, end: m.index + m[0].length })
  }
  if (phones) {
    re = /(?<![\w.]|\d[ .-])(?:\+\d{1,3}[ .-]?)?(?:\(\d{2,4}\)[ .-]?|\d{2,4}[ .-])\d{3,4}[ .-]?\d{3,5}(?![\w]|[ .-]\d)/g
    while ((m = re.exec(text))) {
      var d = m[0].replace(/\D/g, '')
      if (d.length >= 9 && d.length <= 15 && !/^(?:19|20)\d\d[ .-]\d\d[ .-]\d\d$/.test(m[0])) found.push({ kind: 'phone', start: m.index, end: m.index + m[0].length })
    }
  }
  var rank = { card: 0, email: 1, key: 2, phone: 3 }
  found.sort(function (a, b) { return (b.end - b.start) - (a.end - a.start) || rank[a.kind] - rank[b.kind] || a.start - b.start })
  var kept = []
  for (var i = 0; i < found.length; i++) {
    var f = found[i], clash = false
    for (var j = 0; j < kept.length; j++) if (f.start < kept[j].end && kept[j].start < f.end) { clash = true; break }
    if (!clash) kept.push(f)
  }
  return kept.sort(function (a, b) { return a.start - b.start })
}
function formrecStartsSecret(value) {
  if (!value) return false
  if (FORMREC_KEY_START.test(value)) return true
  var digits = value.replace(/[ -]/g, '')
  return /^\d{12,}$/.test(digits) && /^[\d -]+$/.test(value)
}
`

type FindFn = (text: string, options?: FindOptions) => Match[]
let compiled: FindFn | undefined

/** The finder, compiled once from FINDER_SOURCE (our own constant, never input). */
export function finder(): FindFn {
  compiled ??= new Function(`${FINDER_SOURCE}\nreturn formrecFind`)() as FindFn
  return compiled
}

/** Matches in a text, positions and kinds only. */
export function findSecrets(text: string, options: FindOptions = {}): Match[] {
  return finder()(text, options)
}

/** The kinds' words for a person. */
export const KIND_WORDS: Record<FindingKind, string> = { email: 'Email address', card: 'Card number', phone: 'Phone number', key: 'Key or token' }

/** What replaces a match in text. A fixed word, never a part of the value. */
export function replacementFor(kind: FindingKind): string {
  return `[redacted ${kind}]`
}
