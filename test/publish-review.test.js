import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { ProjectUnlockSession, ProjectVersion, ScadaAsset } from '../api/_lib/models.js'
import { readProjectVersions } from '../api/_handlers/versions.js'
import { createProjectSchema, PROJECT_SCHEMA_VERSION } from '../shared/project-schema.js'
import { comparePublishedDraft, reviewSampleTags, reviewSampleValues } from '../shared/publish-review.js'

const position = { x: 30, y: 40, width: 140, height: 80, rotation: 0 }
const draftSchema = (projectType = 'iot-dashboard') => createProjectSchema({ id: 'plant', name: 'Plant', slug: 'plant', projectType })
const widget = (id, type, tagId, properties = {}) => ({ id, name: id, type, position, binding: { tagId }, properties })
const project = { id: 'plant', workspaceId: 'workspace', projectType: 'scada', activeVersionId: 'active' }
const editor = { id: 'editor', workspaceId: 'workspace', role: 'EDITOR', sessionId: 'session' }
const request = { method: 'GET', query: { projectId: 'plant', view: 'active-review', versionId: 'other' } }

test('review distinguishes layout, tag binding, effective alarm rules, additions and removals', () => {
  const published = draftSchema()
  published.tags = [
    { id: 'one', name: 'Level A', dataType: 'number', alarmRule: { operator: 'gte', value: 70 } },
    { id: 'two', name: 'Level B', dataType: 'number' },
  ]
  published.components = [widget('alarm', 'alarm', 'one'), widget('meter', 'value-span', 'one'), widget('removed', 'gauge', 'one')]
  const draft = structuredClone(published)
  draft.tags[0].alarmRule.value = 80
  const meter = draft.components[1]
  meter.binding.tagId = 'two'
  meter.responsivePositions = { mobile: { x: 10, y: 200, width: 170, height: 90, rotation: 0 } }
  draft.components.splice(2, 1, widget('new', 'text-label', null))
  const baseline = { schema: published, schematicId: 'original' }
  draft.project.svgAssetId = 'replacement'

  const desktop = comparePublishedDraft(baseline, draft, 'desktop')
  const mobile = comparePublishedDraft(baseline, draft, 'mobile')
  assert.deepEqual(desktop.changes.find(change => change.id === 'meter').details.map(detail => detail.label), ['Tag binding'])
  assert.deepEqual(mobile.changes.find(change => change.id === 'meter').details.map(detail => detail.label), ['Position / size', 'Tag binding'])
  assert.deepEqual(mobile.changes.find(change => change.id === 'alarm').details, [
    { label: 'Alarm / thresholds', before: '≥ 70 · tag', after: '≥ 80 · tag' },
  ])
  assert.deepEqual(desktop.changes.map(change => change.status), ['changed', 'changed', 'added', 'removed'])
  assert.equal(desktop.project[0].label, 'Schematic')
})

test('review highlights a popup owner for its controls and ignores JSON field ordering', () => {
  const published = draftSchema()
  const control = widget('motor', 'control-button', null, { label: 'Start', buttonColor: '#fff' })
  published.components = [{ ...widget('popup', 'control-popup', null), children: ['motor'] }, control]
  const draft = structuredClone(published)
  draft.components[1].properties = { buttonColor: '#fff', label: 'Start' }
  const snapshot = { schema: published }
  assert.deepEqual(comparePublishedDraft(snapshot, draft, 'desktop').changes, [])
  draft.components[1].properties.label = 'Stop'
  const [change] = comparePublishedDraft(snapshot, draft, 'desktop').changes
  assert.equal(change.publishedTarget, 'popup')
  assert.equal(change.draftTarget, 'popup')
  assert.deepEqual(change.details, [{ label: 'Properties' }])
})

test('both canvases receive the same compatible sample and separate samples for changed tag types', () => {
  const published = draftSchema()
  published.tags = [{ id: 'level', name: 'Level', dataType: 'number' }, { id: 'mode', name: 'Mode', dataType: 'number' }]
  published.components = [widget('level', 'gauge', 'level'), widget('mode', 'value-span', 'mode')]
  const draft = structuredClone(published)
  draft.tags[1].dataType = 'boolean'
  const tags = reviewSampleTags(published, draft)
  assert.deepEqual(tags.map(tag => tag.id), ['level:number', 'mode:number', 'mode:boolean'])
  const values = { 'level:number': 66, 'mode:number': 2, 'mode:boolean': true }
  assert.deepEqual(reviewSampleValues(published, values), { level: 66, mode: 2 })
  assert.deepEqual(reviewSampleValues(draft, values), { level: 66, mode: true })
})

test('active review checks workspace, Builder permission and PIN before querying snapshots', async t => {
  t.mock.method(ProjectVersion, 'findOne', () => assert.fail('The snapshot must stay private'))
  t.mock.method(ProjectUnlockSession, 'exists', async () => null)
  const unrelated = response()
  await readProjectVersions(request, unrelated, { ...editor, workspaceId: 'other' }, project)
  assert.equal(unrelated.statusCode, 404)
  const readOnly = response()
  const denied = { ...editor, role: 'VIEWER' }
  const { ProjectMember } = await import('../api/_lib/models.js')
  t.mock.method(ProjectMember, 'findOne', () => query({ role: 'VIEWER' }))
  await readProjectVersions(request, readOnly, denied, project)
  assert.equal(readOnly.statusCode, 403)
  const locked = response()
  await readProjectVersions(request, locked, editor, { ...project, security: { pinEnabled: true } })
  assert.equal(locked.statusCode, 423)
})

test('active review serves the historical schematic with a read-only, private response', async t => {
  const schema = draftSchema('scada')
  schema.schemaVersion = '1.7.0'
  schema.project.svgAssetId = 'archived-svg'
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>'
  t.mock.method(ProjectVersion, 'findOne', filter => {
    assert.deepEqual(filter, { _id: 'active', projectId: 'plant' })
    return query({ _id: 'active', version: 7, schema, assetId: 'archived-svg', assetChecksum: createHash('sha256').update(svg).digest('hex') })
  })
  const asset = t.mock.method(ScadaAsset, 'findOne', filter => {
    assert.deepEqual(filter, { _id: 'archived-svg', projectId: 'plant' })
    return query({ content: svg })
  })
  const result = response()
  await readProjectVersions(request, result, editor, { ...project, svgAssetId: 'draft-svg' })
  assert.equal(result.statusCode, 200)
  assert.equal(result.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(result.body.snapshot.version, 7)
  assert.equal(result.body.snapshot.svg, svg)
  assert.equal(result.body.snapshot.schema.schemaVersion, PROJECT_SCHEMA_VERSION)
  assert.equal(schema.schemaVersion, '1.7.0')

  asset.mock.mockImplementation(() => query({ content: '<svg/>' }))
  const invalid = response()
  await readProjectVersions(request, invalid, editor, project)
  assert.equal(invalid.statusCode, 409)
  assert.equal(invalid.body.code, 'REVIEW_ASSET_UNAVAILABLE')
})

test('a first publication has no baseline and an unavailable active version returns an error', async t => {
  const find = t.mock.method(ProjectVersion, 'findOne', () => query(null))
  const unpublished = response()
  await readProjectVersions(request, unpublished, editor, { ...project, activeVersionId: null })
  assert.deepEqual(unpublished.body, { snapshot: null })
  assert.equal(find.mock.callCount(), 0)
  const missing = response()
  await readProjectVersions(request, missing, editor, project)
  assert.equal(missing.statusCode, 409)
  assert.equal(missing.body.code, 'VERSION_MISSING')
})

function query(value) {
  return { select() { return this }, async lean() { return value } }
}

function response() {
  return {
    headers: new Map(),
    setHeader(name, value) { this.headers.set(name, value) },
    status(code) { this.statusCode = code; return this },
    json(value) { this.body = value; return this },
  }
}
