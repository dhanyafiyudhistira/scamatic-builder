import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createComponentInstance } from '../shared/component-registry.js'
import { createNodeRedExport, serializeNodeRedExport } from '../shared/node-red-export.js'
import { createProjectSchema, validateProjectSchema } from '../shared/project-schema.js'
import { planWinccFlowImport, repairWinccImportedGaugeZones } from '../shared/wincc-flow.js'

const { instance } = await WebAssembly.instantiate(readFileSync(new URL('../src/platform/wincc-flow-engine.wasm', import.meta.url)))

function runWasm(text) {
  const bytes = new TextEncoder().encode(text)
  const { memory, reserve_input, preview_flow, output_length } = instance.exports
  const input = reserve_input(bytes.length)
  assert.notEqual(input, 0)
  new Uint8Array(memory.buffer, input, bytes.length).set(bytes)
  const output = preview_flow()
  return JSON.parse(new TextDecoder().decode(new Uint8Array(memory.buffer, output, output_length())))
}

test('the Rust WASM converts the existing SCADA export into a static, repeatable WinCC import', () => {
  const origin = createProjectSchema({ id: 'plant', name: 'Plant', slug: 'plant' })
  origin.tags.push({
    id: 'level', name: 'Tank level', path: 'private_plc_address', sourceId: 'source_mock',
    dataType: 'number', access: 'read', engineering: { min: 0, max: 80, unit: '%' },
  })
  const gauge = createComponentInstance('gauge', { id: 'gauge', canvas: origin.project.canvas, tagId: 'level' })
  const label = createComponentInstance('text-label', { id: 'label', canvas: origin.project.canvas })
  label.properties.text = 'Tank A'
  origin.components.push(gauge, label)
  const report = runWasm(serializeNodeRedExport(createNodeRedExport(origin)))
  assert.equal(report.flowName, 'Plant')
  assert.equal(report.widgets.length, 2)
  assert.deepEqual(report.widgets[0].reference, { name: 'Tank level', dataType: 'number', unit: '%' })
  assert.deepEqual(report.widgets[0].range, { min: 0, max: 80 })
  assert.equal(report.widgets[1].reference, undefined)
  assert.doesNotMatch(JSON.stringify(report), /private_plc_address/)

  const destination = createProjectSchema({ id: 'wincc', name: 'WinCC', slug: 'wincc' })
  destination.dataSources = []
  const existing = createComponentInstance('text-label', { id: 'keep', canvas: destination.project.canvas })
  destination.components.push(existing)
  let id = 0
  const first = planWinccFlowImport(destination, report.widgets, () => `imported-${++id}`)
  assert.equal(first.schema.components[0], existing)
  assert.deepEqual(first.schema.tags, [])
  assert.deepEqual(first.schema.dataSources, [])
  assert.deepEqual(first.added.map(component => component.binding.tagId), [null, null])
  assert.equal(first.added[1].properties.text, 'Tank A')
  assert.equal(first.added[0].properties.max, 80)
  assert.equal(first.added[0].properties.lowZoneEnd, 24)
  assert.equal(first.added[0].properties.highZoneStart, 56)
  assert.equal(first.overlaps, 0)
  assert.deepEqual(validateProjectSchema(first.schema, { templateOnly: true }).filter(issue => issue.severity === 'error'), [])

  const second = planWinccFlowImport(first.schema, report.widgets, () => assert.fail('An unchanged import needs no new ID'))
  assert.equal(second.schema, first.schema)
  assert.equal(second.reused, 2)
})

test('the Rust WASM accepts ordinary Node-RED dashboard JSON and rejects malformed input', () => {
  const report = runWasm(JSON.stringify([
    { id: 'tab', type: 'tab', name: 'Test dashboard' },
    { id: 'value', type: 'ui_text', label: 'Value' },
    { id: 'gauge', type: 'ui-gauge', name: 'Pressure', topic: 'Pressure', min: '0', max: '10', unit: 'bar' },
    { id: 'chart', type: 'ui_chart' },
    { id: 'exec', type: 'function', func: 'throw new Error("DO NOT EXECUTE")' },
  ]))
  assert.deepEqual(report.widgets.map(widget => widget.type), ['value-span', 'gauge'])
  assert.equal(report.widgets[0].reference, undefined)
  assert.deepEqual(report.widgets[1].range, { min: 0, max: 10 })
  assert.equal(report.skippedWidgets, 1)
  assert.doesNotMatch(JSON.stringify(report), /DO NOT EXECUTE/)
  assert.match(runWasm('{').error, /not valid JSON/)

  const destination = createProjectSchema({ id: 'wincc', name: 'WinCC', slug: 'wincc' })
  const imported = planWinccFlowImport(destination, [report.widgets[1]], () => 'pressure')
  const { min, max, lowZoneEnd, highZoneStart } = imported.added[0].properties
  assert.deepEqual({ min, max, lowZoneEnd, highZoneStart }, { min: 0, max: 10, lowZoneEnd: 3, highZoneStart: 7 })
  assert.deepEqual(validateProjectSchema(imported.schema, { templateOnly: true }).filter(issue => issue.severity === 'error'), [])
})

test('legacy imported Gauge zones are repaired without changing valid zones or manually authored widgets', () => {
  const schema = createProjectSchema({ id: 'saved-wincc', name: 'Saved WinCC', slug: 'saved-wincc' })
  const makeGauge = (id, lowZoneEnd, highZoneStart) => {
    const gauge = createComponentInstance('gauge', { id, canvas: schema.project.canvas })
    Object.assign(gauge.properties, { min: 40, max: 50, lowZoneEnd, highZoneStart, rangeMode: 'custom' })
    return gauge
  }
  const oldImport = makeGauge('old', 30, 70)
  const validImport = makeGauge('valid', 42, 48)
  const manual = makeGauge('manual', 30, 70)
  oldImport.metadata.winccFlowKey = 'dashboard:old'
  validImport.metadata.winccFlowKey = 'dashboard:valid'
  const popup = createComponentInstance('control-popup', { id: 'popup', canvas: schema.project.canvas })
  popup.children = [oldImport.id]
  schema.components = [oldImport, validImport, manual, popup]

  const repaired = repairWinccImportedGaugeZones(schema)
  const gauge = repaired.components[0]
  assert.deepEqual(gauge.properties, { ...oldImport.properties, lowZoneEnd: 43, highZoneStart: 47 })
  assert.equal(gauge.metadata, oldImport.metadata)
  assert.deepEqual(repaired.components.slice(1), [validImport, manual, popup])
  assert.equal(repaired.components[2], manual)
  assert.equal(oldImport.properties.lowZoneEnd, 30)
  assert.equal(repairWinccImportedGaugeZones(repaired), repaired)
  assert.deepEqual(validateProjectSchema(repaired, { templateOnly: true })
    .filter(issue => issue.code === 'gauge.zones').map(issue => issue.path), ['components.2.properties'])
})

test('imported Gauge zones remain finite when the distance between finite bounds overflows', () => {
  const schema = createProjectSchema({ id: 'wide', name: 'Wide range', slug: 'wide' })
  const result = planWinccFlowImport(schema, [{
    key: 'dashboard:wide', type: 'gauge', name: 'Wide range', label: 'Wide range', range: { min: -1e308, max: 1e308 },
  }], () => 'wide-gauge')
  assert.ok(Number.isFinite(result.added[0].properties.lowZoneEnd))
  assert.ok(Number.isFinite(result.added[0].properties.highZoneStart))
  assert.deepEqual(validateProjectSchema(result.schema, { templateOnly: true }).filter(issue => issue.severity === 'error'), [])
})
