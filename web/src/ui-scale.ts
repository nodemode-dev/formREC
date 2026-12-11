export const UI_SCALE_PRESETS = [0.75, 0.9, 1, 1.1, 1.25, 1.5] as const;
export const UI_SCALE_MIN = 0.5;
export const UI_SCALE_MAX = 2;
export const UI_SCALE_STEP = 0.1;
export const UI_SCALE_EVENT = 'formai:ui-scale';

const KEY = 'formai.uiScale';

type Invoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;

function tauriInvoke(): Invoke | null {
  const internals = (window as unknown as { __TAURI_INTERNALS__?: { invoke?: Invoke } }).__TAURI_INTERNALS__;
  return typeof internals?.invoke === 'function' ? internals.invoke : null;
}

export function clampScale(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.round(Math.min(UI_SCALE_MAX, Math.max(UI_SCALE_MIN, value)) * 100) / 100;
}

export function readScale(): number {
  try {
    const raw = localStorage.getItem(KEY);
    return raw === null ? 1 : clampScale(Number(raw));
  } catch {
    return 1;
  }
}

function keep(scale: number): boolean {
  try {
    localStorage.setItem(KEY, String(scale));
    return true;
  } catch {
    return false;
  }
}

function cssZoom(scale: number): void {
  const root = document.documentElement;
  const want = scale === 1 ? '' : String(scale);
  if (root.style.getPropertyValue('zoom') !== want) root.style.setProperty('zoom', want);
}

export function bootScale(): void {
  if (!tauriInvoke()) cssZoom(readScale());
}

export async function setScale(value: number): Promise<number> {
  const scale = clampScale(value);
  keep(scale);
  const invoke = tauriInvoke();
  if (invoke) await invoke('ui_scale_set', { scale });
  else cssZoom(scale);
  document.dispatchEvent(new CustomEvent(UI_SCALE_EVENT, { detail: { scale } }));
  return scale;
}

export async function syncScale(): Promise<number> {
  const invoke = tauriInvoke();
  if (!invoke) return readScale();
  const scale = clampScale(Number(await invoke('ui_scale_get').catch(() => readScale())));
  keep(scale);
  return scale;
}

export const zoomIn = (): Promise<number> => setScale(readScale() + UI_SCALE_STEP);
export const zoomOut = (): Promise<number> => setScale(readScale() - UI_SCALE_STEP);
export const zoomReset = (): Promise<number> => setScale(1);

export function scaleChord(event: KeyboardEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  if (event.key === '=' || event.key === '+') { void zoomIn(); return true; }
  if (event.key === '-' || event.key === '_') { void zoomOut(); return true; }
  if (event.key === '0') { void zoomReset(); return true; }
  return false;
}
