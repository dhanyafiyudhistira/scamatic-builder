import { resolveAlarmRule, describeAlarmRule } from './alarm.js'
import { popupOwnerMap } from './control-popup.js'
import { resolveResponsiveDashboard } from './responsive-dashboard.js'
import { initialMockValue } from './runtime-evaluator.js'
import { componentObservedTagId, componentTagReferences } from './tag-bindings.js'

const VALUE_LIMIT_FIELDS = [
  ['warningLow', 'Warning low'],
  ['warningHigh', 'Warning high'],
  ['criticalLow', 'Critical low'],
  ['criticalHigh', 'Critical high'],
]

export function comparePublishedDraft(snapshot, draft, breakpoint) {
  const before = reviewSide(snapshot.schema, breakpoint)
  const after = reviewSide(draft, breakpoint)
  const changes = []
  for (const [id, widget] of after.widgets) {
    const previous = before.widgets.get(id)
    if (!previous) {
      changes.push({ id, name: widget.name, status: 'added', draftTarget: widget.target })
    } else {
      const details = widgetChanges(previous, widget)
      if (details.length) changes.push({ id, name: widget.name, status: 'changed', publishedTarget: previous.target, draftTarget: widget.target, details })
    }
  }
  for (const [id, widget] of before.widgets) {
    if (!after.widgets.has(id)) changes.push({ id, name: widget.name, status: 'removed', publishedTarget: widget.target })
  }

  const project = []
  if (!same(before.canvas, after.canvas)) {
    project.push({ label: 'Canvas', before: describeCanvas(before.canvas), after: describeCanvas(after.canvas) })
  }
  if ((snapshot.schematicId || null) !== (draft.project.svgAssetId || null)) {
    project.push({
      label: 'Schematic',
      before: snapshot.schematicId ? 'Published schematic' : 'No schematic',
      after: draft.project.svgAssetId ? 'Draft schematic' : 'No schematic',
    })
  }
  return { project, changes, canvases: [before.canvas, after.canvas] }
}

function reviewSide(schema, breakpoint) {
  const components = schema.components || []
  const tags = new Map((schema.tags || []).map(tag => [tag.id, tag]))
  const sources = new Map((schema.dataSources || []).map(source => [source.id, source]))
  const owners = popupOwnerMap(components)
  const visibleIds = new Set(components.filter(component => component.visible !== false).map(component => component.id))
  const { positions, canvas } = resolveResponsiveDashboard(schema, breakpoint)
  const widgets = new Map(components.map(component => {
    const { id, type, name, children, binding, visible, zIndex } = component
    const { feedbackTagId, rule, ruleMode, warningLow, warningHigh, criticalLow, criticalHigh, ...properties } = component.properties || {}
    const { x, y, width, height, rotation = 0 } = positions.get(id) || component.position || {}
    const tag = tags.get(componentObservedTagId(component))
    const ownerId = owners.get(id) || null
    const target = ownerId || id
    return [id, {
      name: name || type,
      target: visibleIds.has(target) ? target : null,
      geometry: { x, y, width, height, rotation, layer: zIndex || 1 },
      visible: visible !== false,
      bindings: {
        tag: reviewTag(binding?.tagId, tags, sources),
        feedback: reviewTag(feedbackTagId, tags, sources),
        series: (binding?.tagIds || []).map(tagId => reviewTag(tagId, tags, sources)),
      },
      limits: type === 'alarm' ? resolveAlarmRule(tag, component.properties) : type === 'value-span' ? { warningLow, warningHigh, criticalLow, criticalHigh } : null,
      presentation: {
        name, type, properties, children: children || [], ownerId,
        ...(type !== 'alarm' && { rule, ruleMode }),
      },
    }]
  }))
  return { canvas, widgets }
}

function widgetChanges(previous, current) {
  const details = []
  if (!same(previous.geometry, current.geometry)) {
    details.push({ label: 'Position / size', before: describeGeometry(previous.geometry), after: describeGeometry(current.geometry) })
  }
  if (previous.visible !== current.visible) {
    details.push({ label: 'Visibility', before: previous.visible ? 'Visible' : 'Hidden', after: current.visible ? 'Visible' : 'Hidden' })
  }
  if (!same(previous.bindings, current.bindings)) {
    details.push({ label: 'Tag binding', before: describeBindings(previous.bindings), after: describeBindings(current.bindings) })
  }
  if (!same(previous.limits, current.limits)) {
    details.push({ label: 'Alarm / thresholds', before: describeLimits(previous.limits), after: describeLimits(current.limits) })
  }
  if (!same(previous.presentation, current.presentation)) details.push({ label: 'Properties' })
  return details
}

function reviewTag(id, tags, sources) {
  if (!id) return null
  const { name, dataType, path, sourceId, unit } = tags.get(id) || {}
  const { connectorRef, environmentRef } = sources.get(sourceId) || {}
  return { id, name, dataType, path, unit, sourceId, connectorRef, environmentRef }
}

function describeBindings({ tag, feedback, series }) {
  const label = value => value
    ? [value.name || value.id, value.dataType, value.path, value.unit, value.connectorRef || value.sourceId, value.environmentRef].filter(Boolean).join(' · ')
    : 'Unbound'
  if (series.length) return series.map(label).join(', ')
  return feedback ? `${label(tag)} · Feedback ${label(feedback)}` : label(tag)
}

function describeLimits(limits) {
  if (!limits) return 'None'
  if (limits.rule) {
    const { rule, source } = limits
    const value = !rule.operator || rule.operator === 'truthy' ? 'True' : describeAlarmRule(rule)
    return `${value} · ${source === 'tag' ? 'tag' : 'component'}`
  }
  return VALUE_LIMIT_FIELDS.filter(([key]) => limits[key] != null && limits[key] !== '')
    .map(([key, label]) => `${label} ${limits[key]}`).join(', ') || 'None'
}

function describeGeometry({ x, y, width, height, rotation, layer }) {
  return `X ${x}, Y ${y} · ${width} × ${height} · ${rotation}° · Layer ${layer}`
}

function describeCanvas({ width, height, background }) {
  return `${width} × ${height}${background ? ` · ${background}` : ''}`
}

function same(left, right) {
  const orderFields = (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value
  return JSON.stringify(left, orderFields) === JSON.stringify(right, orderFields)
}

export function reviewSampleTags(published, draft) {
  const byKey = new Map()
  for (const schema of [published, draft]) {
    const inUse = new Set((schema?.components || []).flatMap(componentTagReferences))
    for (const tag of schema?.tags || []) {
      if (inUse.has(tag.id)) byKey.set(sampleKey(tag), tag)
    }
  }
  const countsByName = new Map()
  for (const tag of byKey.values()) {
    const name = tag.name || tag.id
    countsByName.set(name, (countsByName.get(name) || 0) + 1)
  }
  return Array.from(byKey, ([key, tag]) => {
    const name = tag.name || tag.id
    return { id: key, name: countsByName.get(name) > 1 ? `${name} (${tag.dataType} · ${tag.id})` : name, dataType: tag.dataType, initialValue: initialMockValue(tag) }
  })
}

export function reviewSampleValues(schema, samples) {
  return Object.fromEntries((schema.tags || []).map(tag => [tag.id, samples[sampleKey(tag)]]))
}

function sampleKey(tag) {
  return `${tag.id}:${tag.dataType}`
}
