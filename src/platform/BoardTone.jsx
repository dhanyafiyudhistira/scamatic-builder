import { useState } from 'react'
import { useThemeTone } from './ThemeTone.jsx'
import { THEME_TONES } from './theme-tones.js'

export const BOARD_TONE_STORAGE_KEY = 'scamatic.board-tone'
export const LEGACY_BOARD_TONE_STORAGE_KEY = 'scamatic.builder.board-tone'
export const BOARD_TONES = ['dark', 'light']

export function normalizeBoardTone(value) {
  return BOARD_TONES.includes(value) ? value : 'dark'
}

function readBoardTone() {
  try {
    const storage = window.localStorage
    const saved = storage.getItem(BOARD_TONE_STORAGE_KEY) || storage.getItem(LEGACY_BOARD_TONE_STORAGE_KEY)
    return BOARD_TONES.includes(saved) ? saved : null
  } catch {
    return null
  }
}

export function useBoardTone() {
  const themeTone = useThemeTone()
  const [preference, setPreference] = useState(readBoardTone)

  function setBoardTone(value) {
    const tone = normalizeBoardTone(value)
    setPreference(tone)
    try { window.localStorage.setItem(BOARD_TONE_STORAGE_KEY, tone) } catch { /* Keep the selection for this session. */ }
  }

  return [preference ?? THEME_TONES[themeTone].scheme, setBoardTone]
}

export function BoardToneToggle({ value, onChange, compact = false }) {
  const tone = normalizeBoardTone(value)
  const next = tone === 'dark' ? 'light' : 'dark'
  return (
    <button
      type="button"
      className={`sb-board-tone-toggle is-${tone} ${compact ? 'is-compact' : ''}`}
      aria-label={`Board background: ${tone}. Switch to ${next}.`}
      aria-pressed={tone === 'light'}
      title={`Switch board to ${next} mode`}
      onClick={() => onChange(next)}
    >
      <span className="sb-board-tone-icon" aria-hidden="true">{tone === 'dark' ? '☾' : '☀'}</span>
      {!compact && <>Board: {tone === 'dark' ? 'Dark' : 'Light'}</>}
    </button>
  )
}
