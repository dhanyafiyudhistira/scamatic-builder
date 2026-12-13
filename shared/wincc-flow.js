import { createComponentInstance } from './component-registry.js'
import { resolveGaugeZones } from './numeric-tag-config.js'
import { findAvailablePosition } from './placement.js'
import { WINCC_TEMPLATE_COMPONENT_TYPES } from './project-type.js'

const DATA_TYPES = new Set(['boolean', 'number', 'string', 'enum', 'datetime', 'unknown'])

export function winccDataReference(value) {
  if (typeof value?.name !== 'string' || !value.name.trim() || !DATA_TYPES.has(value.dataType)) return null
  return {
    name: value.name.trim().slice(0, 160),
    dataType: value.dataType,
    unit: typeof value.unit === 'string' ? value.unit.trim().slice(0, 24) : '',
  }
}

export function describeWinccReference(reference) {
  return [reference.name, reference.dataType === 'unknown' ? '' : reference.dataType, reference.unit].filter(Boolean).join(' · ')
}

export function repairWinccImportedGaugeZones(schema) {
  if (!Array.isArray(schema?.components)) return schema
  let changed = false
  const components = schema.components.map(component => {
    const properties = component?.properties
    if (component?.type !== 'gauge' || !component.metadata?.winccFlowKey || properties?.rangeMode !== 'custom') return component
    const { min, max } = properties
    if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return component
    const { lowZoneEnd, highZoneStart, source } = resolveGaugeZones({ min, max }, properties)
    if (source === 'component') return component
    changed = true
    return { ...component, properties: { ...properties, lowZoneEnd, highZoneStart } }
  })
  return changed ? { ...schema, components } : schema
}

export function planWinccFlowImport(schema, widgets, makeId) {
  const canvas = schema.project.canvas
  const occupied = [...schema.components]
  const keys = new Set(occupied.map(component => component.metadata?.winccFlowKey))
  let layer = occupied.reduce((highest, component) => Math.max(highest, component.zIndex || 0), 0)
  let reused = 0
  let overlaps = 0
  for (const widget of widgets) {
    if (!WINCC_TEMPLATE_COMPONENT_TYPES.includes(widget.type)) continue
    if (keys.has(widget.key)) {
      reused += 1
      continue
    }
    const component = createComponentInstance(widget.type, { id: makeId('cmp'), canvas })
    component.name = widget.name
    component.zIndex = Math.min(1_000_000, ++layer)
    component.properties[widget.type === 'text-label' ? 'text' : 'label'] = widget.label
    if (widget.type === 'gauge' && widget.range) {
      const { min, max } = widget.range
      const { lowZoneEnd, highZoneStart } = resolveGaugeZones(widget.range)
      Object.assign(component.properties, { min, max, lowZoneEnd, highZoneStart, rangeMode: 'custom' })
    }
    const reference = winccDataReference(widget.reference)
    component.metadata = { winccFlowKey: widget.key, ...(reference && { winccDataReference: reference }) }
    const placement = findAvailablePosition(component.position, occupied, canvas)
    component.position = placement.position
    if (placement.fallback) overlaps += 1
    occupied.push(component)
    keys.add(widget.key)
  }
  const added = occupied.slice(schema.components.length)
  return { schema: added.length ? { ...schema, components: occupied } : schema, added, reused, overlaps }
}

export function winccFlowImportMessage(plan) {
  const count = plan.added.length
  const reused = plan.reused ? ` ${plan.reused} already exist.` : ''
  const overlaps = plan.overlaps ? ` Review placement for ${plan.overlaps} imported widget(s).` : ''
  return `${count} WinCC widget${count === 1 ? '' : 's'} imported.${reused}${overlaps}`
}
