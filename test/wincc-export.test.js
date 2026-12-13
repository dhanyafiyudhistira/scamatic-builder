import test from 'node:test'
import assert from 'node:assert/strict'
import { inflateRawSync } from 'node:zlib'
import { exportWinccPackage } from '../api/_lib/wincc-export.js'
import { createComponentInstance } from '../shared/component-registry.js'
import { MARKUP_TYPE } from '../shared/markup-stroke.js'
import { createProjectSchema, validateProjectSchema } from '../shared/project-schema.js'

test('WinCC exports static, unbound widgets and Grindstone artwork without legacy runtime data', () => {
  const schema = createProjectSchema({ id: 'wincc-test', name: 'WinCC Test', slug: 'wincc-test' })
  const button = widget('control-button', { label: 'Open panel' })
  const gauge = widget('gauge', { templateValue: 42 })
  const lamp = widget('indicator-lamp', { templateActive: true, onColor: '#91abee' })
  const pump = widget(MARKUP_TYPE, { tool: 'symbol', symbolId: 'pump.centrifugal', opacity: 1 })
  schema.tags.push({ id: 'legacy-tag', name: 'Legacy tag', path: 'private.source', dataType: 'boolean', access: 'read', sourceId: 'source_mock' })
  lamp.binding.tagId = 'legacy-tag'
  schema.project.runtimeProfile = 'real'

  const original = structuredClone(schema)
  const issues = validateProjectSchema(schema, { templateOnly: true })
  assert.equal(issues.some(issue => issue.severity === 'error' || issue.code === 'binding.missing'), false)
  assert.ok(validateProjectSchema(schema).some(issue => issue.code === 'profile.liveSource'))

  const artifact = exportWinccPackage({ schema, revision: 4 })
  const files = zipEntries(Buffer.from(artifact.contentBase64, 'base64'))
  const manifest = JSON.parse(files.get('manifest.json'))
  assert.equal(manifest.format, 'scamatic-wincc-unified/v2')
  assert.equal(manifest.source.revision, 4)
  assert.equal('tags' in manifest, false)
  assert.equal('dataSources' in manifest, false)
  assert.equal(files.get('manifest.json').includes('legacy-tag'), false)
  assert.equal(files.get('manifest.json').includes('private.source'), false)
  assert.equal(files.has('data-references.json'), false)
  assert.equal(artifact.componentCount, 4)
  assert.equal(artifact.graphicCount, 1)
  assert.equal(manifest.screen.items.find(item => item.kind === 'control-button').text, 'Open panel')
  assert.equal(manifest.screen.items.find(item => item.kind === 'gauge').value, 42)
  assert.equal(manifest.screen.items.find(item => item.kind === 'indicator-lamp').color, '#91abee')
  const graphic = manifest.screen.items.find(item => item.kind === 'industrial-graphic')
  assert.match(files.get(graphic.file), /<svg\b/)
  assert.ok(files.has('assets/grindstone/LICENSE.txt'))
  assert.match(files.get('scripts/wincc-template.js'), /HMIRuntime\.Trace\("Button tapped: Open panel"\)/)
  assert.deepEqual(schema, original)

  function widget(type, properties) {
    const component = createComponentInstance(type, { id: type, index: schema.components.length, canvas: schema.project.canvas })
    component.properties = { ...component.properties, ...properties }
    schema.components.push(component)
    return component
  }
})

test('WinCC packages imported reference text as a separate engineering guide', () => {
  const schema = createProjectSchema({ id: 'wincc-reference', name: 'WinCC Reference', slug: 'wincc-reference' })
  const gauge = createComponentInstance('gauge', { id: 'level', canvas: schema.project.canvas })
  gauge.metadata.winccDataReference = { name: 'Tank level', dataType: 'number', unit: '%', path: 'private_topic' }
  schema.components.push(gauge)
  const artifact = exportWinccPackage({ schema, revision: 4 })
  const files = zipEntries(Buffer.from(artifact.contentBase64, 'base64'))
  assert.deepEqual(JSON.parse(files.get('data-references.json')), {
    screen: 'SCAMATIC_Overview',
    references: [{ screenObject: 'SB_Item_001', widgetName: gauge.name, name: 'Tank level', dataType: 'number', unit: '%' }],
  })
  assert.doesNotMatch(files.get('manifest.json'), /Tank level|private_topic/)
})

test('WinCC can export a legacy imported Gauge with out-of-range color zones', () => {
  const schema = createProjectSchema({ id: 'legacy-wincc', name: 'Legacy WinCC', slug: 'legacy-wincc' })
  const gauge = createComponentInstance('gauge', { id: 'legacy-gauge', canvas: schema.project.canvas })
  Object.assign(gauge.properties, { min: 0, max: 10, rangeMode: 'custom', lowZoneEnd: 30, highZoneStart: 70, templateValue: 5 })
  gauge.metadata.winccFlowKey = 'dashboard:legacy-gauge'
  schema.components.push(gauge)
  const artifact = exportWinccPackage({ schema, revision: 1 })
  const manifest = JSON.parse(zipEntries(Buffer.from(artifact.contentBase64, 'base64')).get('manifest.json'))
  assert.equal(manifest.screen.items[0].value, 5)
  assert.equal(gauge.properties.highZoneStart, 70)
})

test('WinCC exports a pop-up screen in child order and connects its launcher to that screen', async () => {
  const schema = createProjectSchema({ id: 'wincc-popup', name: 'WinCC Pop-up', slug: 'wincc-popup' })
  const make = (type, id) => createComponentInstance(type, { id, canvas: schema.project.canvas })
  const popup = make('control-popup', 'popup')
  const gauge = make('gauge', 'gauge')
  const button = make('control-button', 'button')
  const hidden = make('indicator-lamp', 'hidden')
  popup.properties = { ...popup.properties, label: 'Pump "A"', triggerLabel: 'Show pump', columns: 2 }
  popup.children = [button.id, hidden.id, gauge.id]
  gauge.metadata.winccDataReference = { name: 'Pressure', dataType: 'number', unit: 'bar' }
  hidden.visible = false
  schema.components = [gauge, popup, button, hidden]

  const artifact = exportWinccPackage({ schema, revision: 9 })
  const files = zipEntries(Buffer.from(artifact.contentBase64, 'base64'))
  const manifest = JSON.parse(files.get('manifest.json'))
  assert.equal(artifact.componentCount, 3)
  assert.equal(manifest.screen.items.length, 1)
  const [launcher] = manifest.screen.items
  const [screen] = manifest.popupScreens
  assert.equal(launcher.text, 'Show pump')
  assert.equal(screen.name, 'SCAMATIC_Popup_001')
  assert.equal(screen.width, 720)
  assert.deepEqual(screen.items.map(item => item.kind), ['control-button', 'gauge'])
  assert.ok(screen.items[0].x < screen.items[1].x)
  assert.doesNotMatch(launcher.popupScript, /SetTag|Trace/)
  assert.match(files.get('Generate-WinCCProject.ps1'), /Set-PopupButtonEvent \$native \$item\.popupScript/)
  const references = JSON.parse(files.get('data-references.json')).references
  assert.equal(references[0].screen, screen.name)
  assert.equal(references[0].screenObject, screen.items[1].name)

  const calls = []
  const runOnTapped = new Function('HMIRuntime', launcher.popupScript)
  runOnTapped({ UI: { SysFct: { OpenScreenInPopup: (...args) => calls.push(args) } } })
  assert.deepEqual(calls, [['SB_Popup_001', screen.name, false, 'Pump "A"', 600, 456, false, './Screen']])
  const scripts = files.get('scripts/wincc-template.js')
  const handlers = await import('data:text/javascript;base64,' + Buffer.from(scripts).toString('base64'))
  assert.equal(typeof handlers[launcher.name + '_OnTapped'], 'function')
})

test('WinCC permits static popup widgets and rejects slider or nested-popup children', () => {
  const schema = createProjectSchema({ id: 'wincc-popup-input', name: 'WinCC Pop-up', slug: 'wincc-popup-input' })
  const make = type => createComponentInstance(type, { id: type, canvas: schema.project.canvas })
  const popup = make('control-popup')
  const lamp = make('indicator-lamp')
  const slider = make('tuning-slider')
  schema.components = [popup, lamp, slider]
  popup.children = [lamp.id]
  assert.ok(validateProjectSchema(schema).some(issue => issue.code === 'popup.child.type'))
  assert.equal(validateProjectSchema(schema, { templateOnly: true }).some(issue => issue.code === 'popup.child.type'), false)
  popup.children.push(slider.id, popup.id)
  assert.equal(validateProjectSchema(schema, { templateOnly: true }).filter(issue => issue.code === 'popup.child.type').length, 2)
})

function zipEntries(zip) {
  const files = new Map()
  let offset = 0
  while (zip.readUInt32LE(offset) === 0x04034b50) {
    const compressedLength = zip.readUInt32LE(offset + 18)
    const nameLength = zip.readUInt16LE(offset + 26)
    const extraLength = zip.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLength + extraLength
    const dataEnd = dataStart + compressedLength
    files.set(zip.toString('utf8', nameStart, nameStart + nameLength), inflateRawSync(zip.subarray(dataStart, dataEnd)).toString('utf8'))
    offset = dataEnd
  }
  return files
}
