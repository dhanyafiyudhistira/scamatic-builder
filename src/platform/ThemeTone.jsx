import { useSyncExternalStore } from 'react'
import { DEFAULT_THEME_TONE, THEME_TONES, normalizeThemeTone } from './theme-tones.js'

export const THEME_TONE_STORAGE_KEY = 'scamatic.theme-tone'
const THEME_TONE_EVENT = 'scamatic:theme-tone'
const THEME_SCHEMES = { dark: 'Dark', light: 'Light' }

function readThemeTone() {
  try {
    return normalizeThemeTone(window.localStorage.getItem(THEME_TONE_STORAGE_KEY))
  } catch {
    return DEFAULT_THEME_TONE
  }
}

function applyThemeTone(tone) {
  const root = document.documentElement
  const { scheme, finish } = THEME_TONES[tone]
  root.dataset.themeTone = tone
  root.dataset.themeScheme = scheme
  root.dataset.themeFinish = finish
  const themeColor = document.querySelector('meta[name="theme-color"]')
  const background = getComputedStyle(root).getPropertyValue('--sb-bg').trim()
  if (themeColor && background) themeColor.content = background
  window.dispatchEvent(new Event(THEME_TONE_EVENT))
}

function syncThemeTone(event) {
  if (event.key === THEME_TONE_STORAGE_KEY || event.key === null) applyThemeTone(readThemeTone())
}

export function initializeThemeTone() {
  if (typeof window === 'undefined') return
  applyThemeTone(readThemeTone())
  window.addEventListener('storage', syncThemeTone)
}

function currentThemeTone() {
  return normalizeThemeTone(document.documentElement.dataset.themeTone)
}

function subscribeThemeTone(listener) {
  window.addEventListener(THEME_TONE_EVENT, listener)
  return () => window.removeEventListener(THEME_TONE_EVENT, listener)
}

function setThemeTone(value) {
  const tone = normalizeThemeTone(value)
  try { window.localStorage.setItem(THEME_TONE_STORAGE_KEY, tone) } catch { /* keep the active theme for this session */ }
  applyThemeTone(tone)
}

export function useThemeTone() {
  return useSyncExternalStore(subscribeThemeTone, currentThemeTone, () => DEFAULT_THEME_TONE)
}

export function ThemeToneSelect({ id }) {
  const tone = useThemeTone()
  return (
    <select id={id} className="sb-theme-tone" aria-label={id ? undefined : 'Application theme'} value={tone} onChange={event => setThemeTone(event.target.value)}>
      {Object.entries(THEME_SCHEMES).map(([scheme, label]) => (
        <optgroup key={scheme} label={label}>
          {Object.entries(THEME_TONES).filter(([, theme]) => theme.scheme === scheme).map(([value, theme]) => (
            <option key={value} value={value}>{theme.label}</option>
          ))}
        </optgroup>
      ))}
    </select>
  )
}
