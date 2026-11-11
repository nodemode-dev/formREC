/**
 * Starting playback the one way every player and editor does. No DOM building and no imports, so the editors' timeline
 * (sync.ts) and the control bar (player-controls.ts, which the share page serves) both take it without pulling each
 * other in. The share page serves this file from its fixed list (src/features/share/listener.ts STATIC, export.ts).
 */

/**
 * Start playing `el`. A play the browser refuses (the autoplay policy, a source it cannot play) must not leave a bar
 * saying "playing" over a picture that is not: the element is paused, and a `playrefused` event (detail: the error's
 * name) makes every bar on it draw that, with the reason on its frame as data-play-error. A play cut short by a load or
 * a pause (AbortError) is already drawn by the events that cut it. Resolves true when it plays.
 */
export function startPlay(el: HTMLMediaElement): Promise<boolean> {
  return el.play().then(() => true, (err: unknown) => {
    const name = err instanceof DOMException ? err.name : 'Error'
    if (name !== 'AbortError') el.pause()
    el.dispatchEvent(new CustomEvent('playrefused', { detail: name }))
    return false
  })
}
