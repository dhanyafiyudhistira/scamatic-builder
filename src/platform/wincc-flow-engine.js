import wasmUrl from './wincc-flow-engine.wasm?url'

export const WINCC_FLOW_MAX_BYTES = 2 * 1024 * 1024
let engine

export async function previewWinccFlow(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input)
  if (bytes.byteLength > WINCC_FLOW_MAX_BYTES) throw new Error('Flow JSON exceeds the 2 MB import limit.')
  engine ??= loadEngine().catch(error => {
    engine = undefined
    throw error
  })
  const { memory, reserve_input, preview_flow, output_length } = await engine
  const inputOffset = reserve_input(bytes.byteLength)
  if (!inputOffset) throw new Error('Unable to prepare the flow JSON for import.')
  new Uint8Array(memory.buffer, inputOffset, bytes.byteLength).set(bytes)
  const outputOffset = preview_flow()
  const output = new Uint8Array(memory.buffer, outputOffset, output_length())
  const report = JSON.parse(new TextDecoder().decode(output))
  if (report.error) throw new Error(report.error)
  return report
}

async function loadEngine() {
  try {
    const response = await fetch(wasmUrl)
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const { instance } = await WebAssembly.instantiate(await response.arrayBuffer())
    return instance.exports
  } catch (error) {
    throw new Error('Unable to load the WinCC flow converter. Reopen the Builder and try again.', { cause: error })
  }
}
