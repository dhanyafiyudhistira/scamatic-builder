import { spawnSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../', import.meta.url)
const build = spawnSync('cargo', [
  'build', '--locked', '--release', '--package', 'scamatic-wincc-flow',
  '--target', 'wasm32-unknown-unknown', '--target-dir', 'target/wincc-flow',
], { cwd: fileURLToPath(root), stdio: 'inherit' })
if (build.error) throw build.error
if (build.status !== 0) process.exit(build.status || 1)

copyFileSync(
  new URL('target/wincc-flow/wasm32-unknown-unknown/release/scamatic_wincc_flow.wasm', root),
  new URL('src/platform/wincc-flow-engine.wasm', root),
)
