export const DEFAULT_THEME_TONE = 'matte'

export const THEME_TONES = Object.freeze({
  matte: { label: 'Dark Grey Matte', scheme: 'dark', finish: 'matte' },
  skeuomorphic: { label: 'Dark Skeuomorphic', scheme: 'dark', finish: 'skeuomorphic' },
  light: { label: 'Light Grey Matte', scheme: 'light', finish: 'matte' },
  'light-skeuomorphic': { label: 'Light Skeuomorphic', scheme: 'light', finish: 'skeuomorphic' },
})

export function normalizeThemeTone(value) {
  if (value === 'cyan') return 'skeuomorphic'
  return Object.hasOwn(THEME_TONES, value) ? value : DEFAULT_THEME_TONE
}
