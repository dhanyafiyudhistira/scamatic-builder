import { useSyncExternalStore } from 'react'

export const THEME_TONE_STORAGE_KEY = 'scamatic.theme-tone'
export const THEME_TONE_LABELS = {
  matte: 'Dark Grey Matte',
  skeuomorphic: 'Dark Skeuomorphic',
}
const THEME_TONE_EVENT = 'scamatic:theme-tone'

export function normalizeThemeTone(value) {
  return value === 'skeuomorphic' || value === 'cyan' ? 'skeuomorphic' : 'matte'
}

export function initializeThemeTone() {
  let stored
  try { stored = localStorage.getItem(THEME_TONE_STORAGE_KEY) } catch { /* storage may be unavailable */ }
  const tone = normalizeThemeTone(stored)
  if (typeof document !== 'undefined') document.documentElement.dataset.themeTone = tone
  return tone
}

function currentThemeTone() {
  return normalizeThemeTone(document.documentElement.dataset.themeTone)
}

function subscribeThemeTone(listener) {
  window.addEventListener(THEME_TONE_EVENT, listener)
  return () => window.removeEventListener(THEME_TONE_EVENT, listener)
}

function toggleThemeTone() {
  const next = currentThemeTone() === 'matte' ? 'skeuomorphic' : 'matte'
  document.documentElement.dataset.themeTone = next
  try { localStorage.setItem(THEME_TONE_STORAGE_KEY, next) } catch { /* keep the active theme for this session */ }
  window.dispatchEvent(new Event(THEME_TONE_EVENT))
}

export function useThemeTone() {
  return [useSyncExternalStore(subscribeThemeTone, currentThemeTone), toggleThemeTone]
}

export function ThemeToneToggle() {
  const [tone, toggle] = useThemeTone()
  return (
    <button type="button" className="sb-theme-tone" role="switch" aria-label="Dark Skeuomorphic theme" aria-checked={tone === 'skeuomorphic'} onClick={toggle}>
      <strong>{THEME_TONE_LABELS[tone]}</strong>
      <span className="sb-theme-tone-track" aria-hidden="true" />
    </button>
  )
}
