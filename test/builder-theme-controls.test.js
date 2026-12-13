import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { THEME_TONES, normalizeThemeTone } from '../src/platform/theme-tones.js'

test('theme choices cover two schemes and two finishes with stable stored values', () => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(THEME_TONES).map(([value, { scheme, finish }]) => [value, [scheme, finish]])),
    {
      matte: ['dark', 'matte'],
      skeuomorphic: ['dark', 'skeuomorphic'],
      light: ['light', 'matte'],
      'light-skeuomorphic': ['light', 'skeuomorphic'],
    },
  )
  for (const value of Object.keys(THEME_TONES)) assert.equal(normalizeThemeTone(value), value)
  assert.equal(normalizeThemeTone('cyan'), 'skeuomorphic')
  assert.equal(normalizeThemeTone('unknown'), 'matte')
  assert.equal(normalizeThemeTone(null), 'matte')
})

test('Builder keeps theme tone global and omits duplicate canvas controls', async () => {
  const source = await readFile(new URL('../src/BuilderPlatform.jsx', import.meta.url), 'utf8')
  const viewMenu = source.slice(source.indexOf('function ViewMenu('), source.indexOf('function HeaderMenuTrigger('))
  const preview = source.slice(source.indexOf('if (preview)'), source.indexOf('const selected ='))

  assert.doesNotMatch(viewMenu, /ThemeToneSelect|onThemeToneChange/)
  assert.doesNotMatch(preview, /ThemeToneSelect/)
  assert.match(source, /<label htmlFor="sb-settings-theme">Appearance<\/label><ThemeToneSelect id="sb-settings-theme" \/>/)
})
