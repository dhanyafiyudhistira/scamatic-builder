import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const sourceFiles = [
  '../src/App.jsx',
  '../src/BuilderPlatform.jsx',
  '../src/platform/ValidationConsole.jsx',
  '../src/runtime/RuntimeApp.jsx',
]

test('checklist controls and success indicators use a neutral Lucide square-check-big', async () => {
  const [icon, css, ...sources] = await Promise.all([
    read('../public/check.svg'),
    read('../src/builder.css'),
    ...sourceFiles.map(read),
  ])

  assert.match(icon, /<svg\b[^>]*stroke="currentColor"/)
  assert.match(icon, /<path d="m9 11 3 3L22 4"/)
  const maskRule = css.match(/input\[type="checkbox"\]::after,\s*\.sb-check-icon\s*\{([^}]+)\}/)?.[1]
  assert.ok(maskRule)
  assert.match(maskRule, /mask:\s*url\('\/check\.svg'\)/)
  assert.doesNotMatch(maskRule, /--sb-success|filter:/)
  assert.match(css, /\.sb-tag-value-control input\[type="checkbox"\]:checked::after\s*\{[\s\S]*?mask:\s*url\('\/check\.svg'\)/)
  assert.match(sources[1], /className="sb-check-icon sb-version-active-mark"/)
  assert.ok(sources.every(source => source.includes('sb-check-icon')))
  assert.doesNotMatch(sources.join('\n'), /src="\/check\.svg"/)
  assert.doesNotMatch(sources.join('\n'), /[✓✔☑]/)
})

function read(path) {
  return readFile(new URL(path, import.meta.url), 'utf8')
}
