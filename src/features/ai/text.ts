/**
 * Words for matching: the one tokenizer the ranked search (BM25 in semantic.ts) and the heuristics share. Lower case,
 * letters and digits only, stop words dropped, a light suffix stem for longer words.
 */
export const STOP = new Set('a an and are as at be but by for from has have i in is it its of on or that the this to was we were what when where which who why will with you your how do does did can'.split(' '))

export function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)).map((w) => (w.length > 4 ? w.replace(/(ing|ed|s)$/, '') : w))
}
