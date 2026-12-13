import { readFileSync } from 'node:fs'
import { createZip } from '../../hosted-runtime/zip.js'
import { MARKUP_TYPE } from '../../shared/markup-stroke.js'
import { CONTROL_POPUP_TYPE, rootRuntimeComponents } from '../../shared/control-popup.js'
import { migrateProjectSchema, validateProjectSchema } from '../../shared/project-schema.js'
import { SCADA_PROJECT_TYPE, WINCC_TEMPLATE_COMPONENT_TYPES, projectTypeOf } from '../../shared/project-type.js'
import { repairWinccImportedGaugeZones, winccDataReference } from '../../shared/wincc-flow.js'

const DEFAULT_COLORS = { background: '#101418', text: '#dce8ef', on: '#22c55e', off: '#64748b', button: '#f6b73c' }

export function exportWinccPackage({ schema: input, revision, schematic }) {
  const schema = repairWinccImportedGaugeZones(migrateProjectSchema(input))
  const issues = validateProjectSchema(schema, { templateOnly: true }).filter(issue => issue.severity === 'error')
  if (issues.length) throw Object.assign(new Error('Fix the draft validation errors before exporting to WinCC.'), { issues })
  if (projectTypeOf(schema) !== SCADA_PROJECT_TYPE) throw new Error('WinCC Unified export requires a SCADA draft.')

  const { project, components } = schema
  const canvas = {
    width: Math.round(project.canvas.width),
    height: Math.round(project.canvas.height),
    background: hexColor(project.canvas.background, DEFAULT_COLORS.background),
  }
  const items = []
  const popupScreens = []
  const references = []
  const warnings = []
  const graphics = new Map()
  let catalog
  const scripts = [
    '// Optional WinCC Unified JavaScript event handlers for the template.',
    'export function traceTemplate(message) {',
    '  HMIRuntime.Trace(String(message));',
    '}',
  ]
  const byId = new Map(components.map(component => [component.id, component]))
  const ordered = rootRuntimeComponents(components).sort((left, right) => (left.zIndex || 0) - (right.zIndex || 0))
  for (const component of ordered) {
    if (component.visible === false) continue
    const label = String(component.name || component.type)
    const properties = component.properties || {}
    const isSymbol = component.type === MARKUP_TYPE && properties.tool === 'symbol'
    if (!isSymbol && !WINCC_TEMPLATE_COMPONENT_TYPES.includes(component.type)) {
      warnings.push(label + ' was skipped because this component has no WinCC mapping yet.')
      continue
    }
    const position = integerRect(component.position, canvas)
    if (!position) {
      warnings.push(label + ' was skipped because it is outside the WinCC screen.')
      continue
    }
    if (component.position.rotation && !isSymbol) warnings.push(label + ' uses the unrotated position in WinCC.')

    const name = 'SB_Item_' + String(items.length + 1).padStart(3, '0')
    const item = { name, kind: component.type, label, ...position }
    if (isSymbol) {
      catalog ??= JSON.parse(readFileSync(new URL('../../builder-egui/assets/grindstone/catalog.json', import.meta.url), 'utf8')).symbols
      const symbol = catalog.find(entry => entry.generator === properties.symbolId)
      if (!symbol) {
        warnings.push(label + ' was skipped because its Grindstone graphic is unavailable.')
        continue
      }
      const graphicName = 'SB_Grindstone_' + symbol.generator.replaceAll(/[^a-zA-Z0-9]/g, '_')
      const file = 'assets/grindstone/' + graphicName + '.svg'
      graphics.set(file, symbol.asset.content)
      items.push({
        ...item,
        kind: 'industrial-graphic',
        graphicName,
        file,
        opacity: properties.opacity ?? 1,
        rotation: Math.round((component.position.rotation || 0) % 360),
        stretch: !!symbol.stretch,
      })
      continue
    }

    if (component.type === CONTROL_POPUP_TYPE) {
      const ordinal = String(popupScreens.length + 1).padStart(3, '0')
      const screenName = 'SCAMATIC_Popup_' + ordinal
      const children = component.children.map(id => byId.get(id)).filter(child => child.visible !== false)
      const layout = popupLayout(children.length, properties, canvas)
      if (!children.length) warnings.push(label + ' has no visible widgets.')
      if (children.length && layout.rowHeight < 44) warnings.push(label + ' uses compact rows. Increase the canvas height or the pop-up column count for more space.')
      const popupItems = children.map((child, index) => {
        const childItem = {
          name: 'SB_P' + ordinal + '_Item_' + String(index + 1).padStart(3, '0'),
          kind: child.type,
          label: String(child.name || child.type),
          ...layout.positions[index],
        }
        return exportWidget(child, childItem, scripts, references, screenName)
      })
      popupScreens.push({ name: screenName, width: layout.width, height: layout.height, background: canvas.background, items: popupItems })
      const caption = String(properties.label || label)
      const script = 'HMIRuntime.UI.SysFct.OpenScreenInPopup(' + [
        'SB_Popup_' + ordinal, screenName, false, caption, layout.left, layout.top, false, './Screen',
      ].map(value => JSON.stringify(value)).join(', ') + ');'
      items.push({
        ...item, kind: 'control-button', text: String(properties.triggerLabel || caption),
        color: hexColor(properties.buttonColor, DEFAULT_COLORS.button), popupScript: script,
      })
      appendButtonScript(scripts, name, script)
      continue
    }
    items.push(exportWidget(component, item, scripts, references))
  }

  if (!items.length) throw new Error('Add a supported widget or a Grindstone symbol before exporting to WinCC.')
  if (schematic) warnings.push('The source schematic is included under assets. Add it to the WinCC screen as a graphic if needed.')
  if (graphics.size) warnings.push('Import the supplied Grindstone SVG files into Project graphics and assign them to the generated Graphic views when the template does not already contain those graphic names.')

  const manifest = {
    format: 'scamatic-wincc-unified/v2',
    tiaVersion: 21,
    source: { name: project.name, slug: project.slug, revision },
    screen: { name: 'SCAMATIC_Overview', ...canvas, items },
    ...(popupScreens.length && { popupScreens }),
    warnings,
  }
  const files = new Map([
    ['manifest.json', JSON.stringify(manifest, null, 2) + '\n'],
    ['README.md', readFileSync(new URL('./wincc/README.md', import.meta.url))],
    ['Generate-WinCCProject.ps1', readFileSync(new URL('./wincc/Generate-WinCCProject.ps1', import.meta.url))],
    ['scripts/wincc-template.js', scripts.join('\n') + '\n'],
    ...graphics,
  ])
  if (graphics.size) files.set('assets/grindstone/LICENSE.txt', readFileSync(new URL('../../public/grindstone-license.txt', import.meta.url)))
  if (schematic) files.set('assets/schematic.svg', schematic)
  if (references.length) files.set('data-references.json', JSON.stringify({ screen: manifest.screen.name, references }, null, 2) + '\n')

  const slug = String(project.slug || 'scada').replace(/[^a-z0-9-]/gi, '-').slice(0, 80)
  return {
    fileName: slug + '-wincc-v21.zip',
    contentBase64: createZip(files).toString('base64'),
    sourceRevision: revision,
    componentCount: items.length + popupScreens.reduce((count, screen) => count + screen.items.length, 0),
    graphicCount: graphics.size,
    warnings,
  }
}

function exportWidget(component, item, scripts, references, screenName) {
  const properties = component.properties || {}
  const reference = winccDataReference(component.metadata?.winccDataReference)
  if (reference) references.push({
    ...(screenName && { screen: screenName }),
    screenObject: item.name, widgetName: item.label, ...reference,
  })

  if (component.type === 'text-label') return { ...item, text: String(properties.text ?? item.label), color: hexColor(properties.textColor, DEFAULT_COLORS.text) }
  if (component.type === 'indicator-lamp') return {
    ...item,
    color: properties.templateActive === true
      ? hexColor(properties.onColor, DEFAULT_COLORS.on)
      : hexColor(properties.offColor, DEFAULT_COLORS.off),
  }
  if (component.type === 'control-button') {
    const text = String(properties.label || item.label)
    appendButtonScript(scripts, item.name, 'HMIRuntime.Trace(' + JSON.stringify('Button tapped: ' + text) + ');')
    return { ...item, text, color: hexColor(properties.buttonColor, DEFAULT_COLORS.button) }
  }
  return { ...item, value: properties.templateValue ?? 0, color: hexColor(properties.textColor, DEFAULT_COLORS.text), background: hexColor(properties.backgroundColor, DEFAULT_COLORS.background) }
}

function appendButtonScript(scripts, name, body) {
  scripts.push('', 'export function ' + name + '_OnTapped(item, x, y, modifiers, trigger) {', '  ' + body, '}')
}

function popupLayout(count, properties, canvas) {
  const padding = 12
  const gap = 8
  const columns = Number(properties.columns ?? 2)
  const rows = Math.max(1, Math.ceil(count / columns))
  const width = Math.min(canvas.width - 2 * padding, Number(properties.dialogWidth ?? 720))
  const maxHeight = canvas.height - 48
  const height = Math.min(maxHeight, 2 * padding + rows * 96 + (rows - 1) * gap)
  const columnWidth = Math.floor((width - 2 * padding - (columns - 1) * gap) / columns)
  const rowHeight = Math.floor((height - 2 * padding - (rows - 1) * gap) / rows)
  const positions = Array.from({ length: count }, (_, index) => ({
    x: padding + (index % columns) * (columnWidth + gap),
    y: padding + Math.floor(index / columns) * (rowHeight + gap),
    width: columnWidth,
    height: rowHeight,
  }))
  return {
    width, height, rowHeight, positions,
    left: Math.floor((canvas.width - width) / 2),
    top: Math.floor((maxHeight - height) / 2),
  }
}

function integerRect(position, canvas) {
  const x = Math.round(position?.x)
  const y = Math.round(position?.y)
  const width = Math.round(position?.width)
  const height = Math.round(position?.height)
  if (![x, y, width, height].every(Number.isFinite) || x < 0 || y < 0 || width < 1 || height < 1 ||
      x + width > canvas.width || y + height > canvas.height) return null
  return { x, y, width, height }
}

function hexColor(value, fallback) {
  return typeof value === 'string' && /^#[\da-f]{6}$/i.test(value) ? value : fallback
}
