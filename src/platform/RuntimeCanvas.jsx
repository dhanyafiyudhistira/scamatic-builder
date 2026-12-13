import { Component, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { commandUiState, evaluateRule, formatRuntimeValue, tuningInteractionState, valueSeverity } from '../../shared/runtime-evaluator.js'
import { commandResultRetentionMs, commandStatusPresentation, isPendingCommandStatus } from '../../shared/command-lifecycle.js'
import { createControlCommandIntentQueue } from '../../shared/control-command-intent.js'
import { offsetBounds, resizeComponentBounds, resolveSmartSnap, selectionBounds } from '../../shared/placement.js'
import { TelemetryChart } from './TelemetryChart.jsx'
import { rootRuntimeComponents } from '../../shared/control-popup.js'
import { CHART_RANGE_PRESETS, DEFAULT_CHART_TARGET_POINTS, chartRangeBounds, chartRangePreset } from '../../shared/chart-time-range.js'
import { seedRuntimeHistory } from '../../shared/runtime-history.js'
import { GAUGE_START_ANGLE, GAUGE_SWEEP_ANGLE, gaugeAngleFor, gaugeArcPath, gaugePoint, gaugeTicks, gaugeValueState } from '../../shared/gauge.js'
import { numericDisplayProperties, numericDisplayUnit, numericEngineering, numericValueOutOfRange, resolveGaugeZones, resolveNumericRange } from '../../shared/numeric-tag-config.js'
import { evaluateAlarmState } from '../../shared/alarm.js'
import { CHART_XLSX_MIME_TYPE, chartExportCsv, chartExportFileName, chartExportWorkbook, createChartExportData } from '../../shared/chart-export.js'
import { DASHBOARD_BREAKPOINTS, dashboardBreakpointForWidth, responsiveDashboardEnabled, responsivePositionPatch, resolveResponsiveDashboard } from '../../shared/responsive-dashboard.js'
import { isIotDashboardProject } from '../../shared/project-type.js'
import { PROCESS_EQUIPMENT_TYPES } from '../../shared/component-registry.js'
import { componentObservedTagId } from '../../shared/tag-bindings.js'
import { isMarkupLayer, MARKUP_TYPE } from '../../shared/markup-stroke.js'
import { MarkupGeometry, MarkupPad } from './MarkupLayer.jsx'

export function RuntimeCanvas({
  schema,
  svg,
  designAssets = {},
  values = {},
  qualities = {},
  histories = {},
  historyStorage = null,
  onLoadChartHistory,
  selectedIds = [],
  editable = false,
  reviewOnly = false,
  isolateSchematic = false,
  templateOnly = false,
  boardTone,
  zoom = 1,
  actorRole = 'VIEWER',
  gridSize = 20,
  snapToGrid = true,
  showGrid = true,
  showRulers = true,
  smartGuides = true,
  onSelect,
  onChange,
  onTransformStart,
  onTransformEnd,
  onDesignFileDrop,
  markupWorkspace = false,
  markupTool,
  onMarkupCommit,
  onCommand,
  commandResults = {},
  commandConnectionAvailable = true,
  responsiveBreakpoint = 'auto',
}) {
  const shellRef = useRef(null)
  const canvasRef = useRef(null)
  const [guides, setGuides] = useState({ x: null, y: null })
  const [coordinate, setCoordinate] = useState(null)
  const [transformHud, setTransformHud] = useState(null)
  const [expandedChartId, setExpandedChartId] = useState(null)
  const [openPopupId, setOpenPopupId] = useState(null)
  const [fileDragOver, setFileDragOver] = useState(false)
  const [operationModes, setOperationModes] = useState({})
  const [automaticBreakpoint, setAutomaticBreakpoint] = useState('desktop')
  const coordinateFrameRef = useRef(null)
  const pendingCoordinateRef = useRef(null)
  const popupReturnFocusRef = useRef(null)
  const commandHandlerRef = useRef(onCommand)
  commandHandlerRef.current = onCommand
  const responsive = responsiveDashboardEnabled(schema)
  // Render each schematic in its own SVG image document so matching IDs in
  // the two versions cannot share gradients, masks or other references.
  const isolatedSchematic = useMemo(() => (reviewOnly || isolateSchematic) && svg ? `data:image/svg+xml,${encodeURIComponent(svg)}` : null, [reviewOnly, isolateSchematic, svg])
  const explicitBreakpoint = DASHBOARD_BREAKPOINTS.includes(responsiveBreakpoint) ? responsiveBreakpoint : null
  const activeBreakpoint = responsive ? (explicitBreakpoint || automaticBreakpoint) : 'desktop'
  const responsiveLayout = useMemo(() => resolveResponsiveDashboard(schema, activeBreakpoint), [activeBreakpoint, schema])
  const canvas = responsiveLayout.canvas
  const componentPositions = responsiveLayout.positions
  const activeGridSize = responsive && activeBreakpoint !== 'desktop' ? responsiveLayout.gridSize : gridSize
  const tags = useMemo(() => new Map((schema?.tags || []).map(tag => [tag.id, tag])), [schema?.tags])
  const components = schema?.components || []
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const componentById = useMemo(() => new Map(components.map(component => [component.id, component])), [components])
  const rootComponents = useMemo(() => rootRuntimeComponents(components), [components])
  const expandedChart = (schema?.components || []).find(component => component.id === expandedChartId && component.type === 'chart' && component.visible !== false)
  const openPopup = componentById.get(openPopupId)
  const operationShifters = useMemo(() => components.filter(component => component.type === 'operation-shifter'), [components])
  useEffect(() => {
    if (!responsive || explicitBreakpoint || !shellRef.current) return undefined
    const node = shellRef.current
    const update = width => setAutomaticBreakpoint(previous => {
      const next = dashboardBreakpointForWidth(width)
      return previous === next ? previous : next
    })
    update(node.getBoundingClientRect().width)
    if (typeof globalThis.ResizeObserver === 'function') {
      const observer = new globalThis.ResizeObserver(entries => update(entries[0]?.contentRect?.width || node.getBoundingClientRect().width))
      observer.observe(node)
      return () => observer.disconnect()
    }
    const onResize = () => update(node.getBoundingClientRect().width)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [explicitBreakpoint, responsive])
  const operationOwnerByComponent = useMemo(() => {
    const owners = new Map()
    for (const shifter of operationShifters) {
      for (const componentId of shifter.properties?.controlledComponentIds || []) {
        if (!owners.has(componentId)) owners.set(componentId, shifter)
      }
    }
    return owners
  }, [operationShifters])
  const invokeCommand = useCallback((...args) => commandHandlerRef.current?.(...args), [])
  const stableCommandHandler = onCommand ? invokeCommand : undefined
  const expandChart = useCallback(componentId => setExpandedChartId(componentId), [])
  const changeOperationMode = useCallback((componentId, mode) => {
    setOperationModes(previous => ({ ...previous, [componentId]: mode }))
  }, [])
  const scheduleCoordinate = useCallback(nextCoordinate => {
    pendingCoordinateRef.current = nextCoordinate
    if (coordinateFrameRef.current !== null) return
    coordinateFrameRef.current = window.requestAnimationFrame(() => {
      coordinateFrameRef.current = null
      const next = pendingCoordinateRef.current
      pendingCoordinateRef.current = null
      setCoordinate(previous => previous?.x === next?.x && previous?.y === next?.y ? previous : next)
    })
  }, [])
  const clearCoordinate = useCallback(() => {
    pendingCoordinateRef.current = null
    if (coordinateFrameRef.current !== null) window.cancelAnimationFrame(coordinateFrameRef.current)
    coordinateFrameRef.current = null
    setCoordinate(previous => previous === null ? previous : null)
  }, [])

  useEffect(() => () => {
    if (coordinateFrameRef.current !== null) window.cancelAnimationFrame(coordinateFrameRef.current)
  }, [])

  useEffect(() => {
    setOperationModes(previous => {
      const next = { ...previous }
      let changed = false
      for (const shifter of operationShifters) {
        const observedTagId = shifter.properties?.feedbackTagId || shifter.binding?.tagId
        const observed = String(values[observedTagId] || '').toLowerCase()
        const resolved = ['manual', 'auto', 'reset'].includes(observed) ? observed : next[shifter.id] || 'manual'
        if (next[shifter.id] !== resolved) { next[shifter.id] = resolved; changed = true }
      }
      return changed ? next : previous
    })
  }, [operationShifters, values])

  const operationLockFor = useCallback(componentId => {
    const owner = operationOwnerByComponent.get(componentId)
    const mode = owner ? operationModes[owner.id] || 'manual' : 'manual'
    return owner && mode !== 'manual' ? `${mode.toUpperCase()} LOCK` : ''
  }, [operationModes, operationOwnerByComponent])

  useEffect(() => {
    if (editable || (expandedChartId && !expandedChart)) setExpandedChartId(null)
  }, [editable, expandedChart, expandedChartId])

  useEffect(() => {
    if (editable || (openPopupId && openPopup?.type !== 'control-popup')) setOpenPopupId(null)
  }, [editable, openPopup, openPopupId])

  useEffect(() => {
    if (!expandedChartId) return
    const closeOnEscape = event => {
      if (event.key === 'Escape') setExpandedChartId(null)
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [expandedChartId])

  const changeRenderedPosition = useCallback((component, position, options) => {
    onChange?.(component.id, responsive && activeBreakpoint !== 'desktop'
      ? responsivePositionPatch(component, activeBreakpoint, position)
      : { position }, options)
  }, [activeBreakpoint, onChange, responsive])

  const startTransform = useCallback((event, component, mode) => {
    if (!editable || component.locked || !canvasRef.current) return
    event.preventDefault()
    event.stopPropagation()
    const resizing = mode.startsWith('resize-')
    const additive = !resizing && (event.shiftKey || event.ctrlKey || event.metaKey)
    const preserveGroup = mode === 'move' && !additive && selectedIds.length > 1 && selectedIdSet.has(component.id)
    if (!preserveGroup) onSelect?.(component.id, { additive })
    onTransformStart?.()
    const rect = canvasRef.current.getBoundingClientRect()
    const startX = event.clientX
    const startY = event.clientY
    const allComponents = schema?.components || []
    const groupIds = !resizing && mode === 'move' && selectedIdSet.has(component.id) && selectedIds.length > 1
      ? new Set(selectedIds)
      : new Set([component.id])
    const originals = allComponents
      .filter(item => groupIds.has(item.id) && !item.locked)
      .map(item => ({ id: item.id, component: item, position: { ...(componentPositions.get(item.id) || item.position) } }))
    const groupBounds = selectionBounds(originals.map(item => ({ position: item.position })))
    const targetBounds = allComponents
      .filter(item => !groupIds.has(item.id) && item.visible !== false)
      .map(item => componentPositions.get(item.id) || item.position)
    targetBounds.push({ x: 0, y: 0, width: canvas.width, height: canvas.height })

    let pointerFrame = null
    let pendingPointer = null
    const applyMove = pointer => {
      const rawDx = (pointer.clientX - startX) * (canvas.width / rect.width)
      const rawDy = (pointer.clientY - startY) * (canvas.height / rect.height)
      const snap = value => snapToGrid ? snapValue(value, activeGridSize) : value
      scheduleCoordinate(pointerToLogical(pointer, rect, canvas))

      if (resizing) {
        const original = originals[0].position
        const configuredAspectLock = component.type === 'design-image' && component.properties?.lockAspectRatio !== false
        const next = resizeComponentBounds(original, mode.slice('resize-'.length), rawDx, rawDy, canvas, {
          minSize: 24,
          gridSize: activeGridSize,
          snapToGrid,
          lockAspect: pointer.shiftKey ? !configuredAspectLock : configuredAspectLock,
        })
        setTransformHud({ ...next, mode: 'resize' })
        changeRenderedPosition(component, next, { transient: true })
        return
      }

      let dx = snap(groupBounds.x + rawDx) - groupBounds.x
      let dy = snap(groupBounds.y + rawDy) - groupBounds.y
      let nextBounds = offsetBounds(groupBounds, dx, dy)
      if (smartGuides) {
        const tolerance = Math.max(2, 6 * canvas.width / rect.width)
        const matched = resolveSmartSnap(nextBounds, targetBounds, tolerance)
        dx += matched.dx
        dy += matched.dy
        setGuides({ x: matched.xGuide, y: matched.yGuide })
      }
      dx = Math.max(-groupBounds.x, Math.min(canvas.width - groupBounds.x - groupBounds.width, dx))
      dy = Math.max(-groupBounds.y, Math.min(canvas.height - groupBounds.y - groupBounds.height, dy))
      nextBounds = offsetBounds(groupBounds, dx, dy)
      setTransformHud({ ...nextBounds, mode: originals.length > 1 ? 'group' : 'move' })
      for (const original of originals) {
        changeRenderedPosition(original.component, { ...original.position, x: clean(original.position.x + dx), y: clean(original.position.y + dy) }, { transient: true })
      }
    }
    const move = pointer => {
      pendingPointer = pointer
      if (pointerFrame !== null) return
      pointerFrame = window.requestAnimationFrame(() => {
        pointerFrame = null
        const latest = pendingPointer
        pendingPointer = null
        if (latest) applyMove(latest)
      })
    }
    const stop = () => {
      if (pointerFrame !== null) window.cancelAnimationFrame(pointerFrame)
      pointerFrame = null
      const latest = pendingPointer
      pendingPointer = null
      if (latest) applyMove(latest)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      setGuides({ x: null, y: null })
      setTransformHud(null)
      onTransformEnd?.()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }, [activeGridSize, canvas, changeRenderedPosition, componentPositions, editable, onSelect, onTransformEnd, onTransformStart, scheduleCoordinate, schema?.components, selectedIds, selectedIdSet, smartGuides, snapToGrid])

  const launchPopup = useCallback((componentId, trigger) => {
    popupReturnFocusRef.current = trigger || null
    setOpenPopupId(componentId)
  }, [])

  const closePopup = () => {
    setOpenPopupId(null)
    window.requestAnimationFrame(() => popupReturnFocusRef.current?.focus())
  }

  const iotDashboard = isIotDashboardProject(schema)
  const showEmptyHint = !reviewOnly && !markupWorkspace && (templateOnly
    ? !rootComponents.some(component => component.visible !== false)
    : !iotDashboard || !rootComponents.some(component => isMarkupLayer(component) && component.visible !== false))
  return (
    <div ref={shellRef} className={`sb-canvas-shell ${responsive ? `is-responsive-dashboard breakpoint-${activeBreakpoint}` : ''}`}>
      <div
        ref={canvasRef}
        className={`sb-logical-canvas ${editable ? 'is-editable' : ''} ${editable && showGrid ? 'show-grid' : ''} ${fileDragOver ? 'is-file-dragover' : ''} ${boardTone ? `board-tone-${boardTone}` : ''}`}
        inert={reviewOnly ? '' : undefined}
        style={{
          aspectRatio: `${canvas.width}/${canvas.height}`,
          background: boardTone ? (boardTone === 'light' ? '#f2f3ef' : markupWorkspace ? '#151719' : '#101418') : canvas.background,
          '--grid-x': `${Math.max(4, activeGridSize) / canvas.width * 100}%`,
          '--grid-y': `${Math.max(4, activeGridSize) / canvas.height * 100}%`,
          '--major-grid-x': `${Math.max(4, activeGridSize) * 5 / canvas.width * 100}%`,
          '--major-grid-y': `${Math.max(4, activeGridSize) * 5 / canvas.height * 100}%`,
          width: `${Math.max(.35, Math.min(2.5, zoom)) * 100}%`,
          maxWidth: zoom > 1 ? 'none' : responsive ? `${canvas.width}px` : '1500px',
          maxHeight: zoom > 1 || (responsive && activeBreakpoint !== 'desktop') ? 'none' : '100%',
        }}
        onPointerDown={event => { if (event.target === event.currentTarget) onSelect?.(null, { additive: false }) }}
        onPointerMove={event => editable && !markupTool && scheduleCoordinate(pointerToLogical(event, event.currentTarget.getBoundingClientRect(), canvas))}
        onPointerLeave={() => !transformHud && clearCoordinate()}
        onDragOver={event => {
          if (!editable || !onDesignFileDrop || !Array.from(event.dataTransfer?.types || []).includes('Files')) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
          setFileDragOver(true)
        }}
        onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFileDragOver(false) }}
        onDrop={event => {
          if (!editable || !onDesignFileDrop) return
          event.preventDefault()
          setFileDragOver(false)
          const file = event.dataTransfer?.files?.[0]
          if (file) onDesignFileDrop(file, pointerToLogical(event, event.currentTarget.getBoundingClientRect(), canvas))
        }}
      >
        {isolatedSchematic
          ? <img className="sb-svg-background" src={isolatedSchematic} alt="" draggable={false} />
          : svg
          ? <div className="sb-svg-background" aria-hidden="true" dangerouslySetInnerHTML={{ __html: svg }} />
          : showEmptyHint && <div className="sb-empty-canvas">{templateOnly ? 'Add components to design your WinCC screen' : iotDashboard ? 'Add widgets or connect ThingsBoard telemetry to begin' : 'Upload an SVG schematic to begin'}</div>}
        {editable && fileDragOver && <div className="sb-canvas-file-drop" aria-hidden="true"><strong>DROP IMAGE HERE</strong><span>PNG, JPG, or SVG · positioned at your cursor</span></div>}

        {rootComponents.map(component => {
          if (component.visible === false) return null
          const observedTagId = componentObservedTagId(component)
          const value = values[observedTagId]
          const quality = qualities[observedTagId] || 'good'
          const selected = selectedIdSet.has(component.id)
          const markupReference = markupWorkspace && !isMarkupLayer(component)
          return <RuntimeOverlay
            key={component.id}
            component={component}
            layoutPosition={componentPositions.get(component.id)}
            designAsset={designAssets[component.properties?.assetId]}
            canvas={canvas}
            tags={tags}
            value={value}
            quality={quality}
            templateOnly={templateOnly}
            reviewOnly={reviewOnly}
            selected={selected}
            selectedCount={selectedIds.length}
            editable={editable}
            markupReference={markupReference}
            actorRole={actorRole}
            onCommand={stableCommandHandler}
            commandResult={commandResults[component.id]}
            onExpandChart={expandChart}
            onOpenPopup={launchPopup}
            commandConnectionAvailable={commandConnectionAvailable}
            operationMode={operationModes[component.id] || 'manual'}
            onOperationModeChange={changeOperationMode}
            operationLockLabel={operationLockFor(component.id)}
            onStartTransform={editable && !markupReference ? startTransform : null}
            onSelect={onSelect}
          />
        })}
        {editable && showRulers && <CanvasRulers canvas={canvas} gridSize={activeGridSize} />}
        {editable && guides.x !== null && <span className="sb-smart-guide vertical" style={{ left: `${guides.x / canvas.width * 100}%` }} />}
        {editable && guides.y !== null && <span className="sb-smart-guide horizontal" style={{ top: `${guides.y / canvas.height * 100}%` }} />}
        {editable && transformHud && <CoordinateHud data={transformHud} />}
        {editable && coordinate && !transformHud && !markupTool && <div className="sb-cursor-coordinate">X {formatCoordinate(coordinate.x)} · Y {formatCoordinate(coordinate.y)}</div>}
        {editable && markupTool && <MarkupPad key={`${activeBreakpoint}-${markupTool.symbol?.id || markupTool.id}`} canvas={canvas} pointAt={pointerToLogical} tool={markupTool} onCommit={geometry => onMarkupCommit(geometry, { breakpoint: activeBreakpoint, canvas })} />}
        {!editable && expandedChart && (
          <ExpandedChart
            component={expandedChart}
            tags={(expandedChart.binding?.tagIds || []).map(tagId => tags.get(tagId)).filter(Boolean)}
            histories={withCurrentChartSamples(expandedChart, histories, values, qualities)}
            historyStorage={historyStorage}
            onLoadHistory={onLoadChartHistory}
            onClose={() => setExpandedChartId(null)}
          />
        )}
        {!editable && openPopup?.type === 'control-popup' && (
          <ControlPopupDialog
            component={openPopup}
            templateOnly={templateOnly}
            childComponents={(Array.isArray(openPopup.children) ? openPopup.children : []).map(childId => componentById.get(childId)).filter(child => child && child.visible !== false)}
            tags={tags}
            values={values}
            qualities={qualities}
            actorRole={actorRole}
            onCommand={stableCommandHandler}
            commandResults={commandResults}
            commandConnectionAvailable={commandConnectionAvailable}
            operationModes={operationModes}
            onOperationModeChange={changeOperationMode}
            operationLockFor={operationLockFor}
            onClose={closePopup}
          />
        )}
      </div>
    </div>
  )
}

const RuntimeOverlay = memo(function RuntimeOverlay({
  component,
  layoutPosition,
  designAsset,
  canvas,
  tags,
  value,
  quality,
  templateOnly,
  reviewOnly,
  selected,
  selectedCount,
  editable,
  markupReference,
  actorRole,
  onCommand,
  commandResult,
  onExpandChart,
  onOpenPopup,
  commandConnectionAvailable,
  operationMode,
  onOperationModeChange,
  operationLockLabel,
  onStartTransform,
  onSelect,
}) {
  const position = layoutPosition || component.position
  const markupClass = component.type === MARKUP_TYPE ? 'is-markup-stroke' : isMarkupLayer(component) ? 'is-markup-image' : ''
  const tag = tags.get(component.binding?.tagId)
  const chartTags = useMemo(
    () => (component.binding?.tagIds || []).map(tagId => tags.get(tagId)).filter(Boolean),
    [component.binding?.tagIds, tags],
  )

  return (
    <div
      className={`sb-overlay ${selected && !markupReference ? 'is-selected' : ''} ${component.locked ? 'is-locked' : ''} ${markupClass} ${markupReference ? 'is-markup-reference' : ''}`}
      inert={markupReference ? '' : undefined}
      style={{
        left: `${position.x / canvas.width * 100}%`,
        top: `${position.y / canvas.height * 100}%`,
        width: `${position.width / canvas.width * 100}%`,
        height: `${position.height / canvas.height * 100}%`,
        transform: `rotate(${position.rotation || 0}deg)`,
        zIndex: component.zIndex || 1,
      }}
      onPointerDown={onStartTransform ? event => onStartTransform(event, component, 'move') : undefined}
      onClick={editable && !markupReference ? event => {
        event.stopPropagation()
        if (selected && selectedCount > 1) return
        onSelect?.(component.id, { additive: event.shiftKey || event.ctrlKey || event.metaKey })
      } : undefined}
    >
      <RuntimeComponentBoundary componentName={component.name}>
        <RuntimeComponent
          component={component}
          layoutPosition={position}
          designAsset={designAsset}
          tag={tag}
          value={value}
          quality={quality}
          templateOnly={templateOnly}
          reviewOnly={reviewOnly}
          chartTags={chartTags}
          editable={editable}
          actorRole={actorRole}
          onCommand={onCommand}
          commandResult={commandResult}
          onExpandChart={() => onExpandChart(component.id)}
          onOpenPopup={trigger => onOpenPopup(component.id, trigger)}
          commandConnectionAvailable={commandConnectionAvailable}
          operationMode={operationMode}
          onOperationModeChange={mode => onOperationModeChange(component.id, mode)}
          operationLockLabel={operationLockLabel}
        />
      </RuntimeComponentBoundary>
      {editable && selected && !markupReference && !component.locked && RESIZE_HANDLES.map(handle => <button
        type="button"
        className={`sb-resize-handle handle-${handle}`}
        aria-label={`Resize ${component.name} from ${handle}`}
        title={component.type === 'design-image' && handle.length === 2 ? 'Drag to resize · Hold Shift to toggle aspect ratio lock' : 'Drag to resize'}
        key={handle}
        onPointerDown={event => onStartTransform?.(event, component, `resize-${handle}`)}
      />)}
      {editable && component.locked && <span className="sb-lock-badge" title="Component locked">▣</span>}
    </div>
  )
})

const RESIZE_HANDLES = Object.freeze(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'])

function CanvasRulers({ canvas, gridSize }) {
  const xStep = rulerStep(canvas.width, gridSize, 12)
  const yStep = rulerStep(canvas.height, gridSize, 8)
  const xTicks = makeTicks(canvas.width, xStep)
  const yTicks = makeTicks(canvas.height, yStep)
  return (
    <div className="sb-canvas-rulers" aria-hidden="true">
      <div className="sb-ruler-corner">0</div>
      <div className="sb-ruler top">{xTicks.slice(1).map(value => <span key={value} style={{ left: `${value / canvas.width * 100}%` }}>{value}</span>)}</div>
      <div className="sb-ruler left">{yTicks.slice(1).map(value => <span key={value} style={{ top: `${value / canvas.height * 100}%` }}>{value}</span>)}</div>
    </div>
  )
}

function CoordinateHud({ data }) {
  return (
    <div className="sb-coordinate-hud">
      <strong>{data.mode === 'group' ? 'GROUP' : data.mode.toUpperCase()}</strong>
      <span>X {formatCoordinate(data.x)}</span><span>Y {formatCoordinate(data.y)}</span>
      <span>W {formatCoordinate(data.width)}</span><span>H {formatCoordinate(data.height)}</span>
    </div>
  )
}

function pointerToLogical(pointer, rect, canvas) {
  return {
    x: Math.max(0, Math.min(canvas.width, (pointer.clientX - rect.left) * canvas.width / rect.width)),
    y: Math.max(0, Math.min(canvas.height, (pointer.clientY - rect.top) * canvas.height / rect.height)),
  }
}

function rulerStep(length, gridSize, divisions) {
  const grid = Math.max(1, Number(gridSize) || 20)
  return Math.max(grid * 5, Math.ceil(length / divisions / grid) * grid)
}

function makeTicks(length, step) {
  return Array.from({ length: Math.floor(length / step) + 1 }, (_, index) => index * step)
}

function formatCoordinate(value) {
  return Number.isInteger(value) ? value : value.toFixed(1)
}

function clean(value) {
  return Math.abs(value - Math.round(value)) < .0001 ? Math.round(value) : Number(value.toFixed(3))
}

class RuntimeComponentBoundary extends Component {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error) { console.error('Runtime component failed:', this.props.componentName, error) }
  render() { return this.state.failed ? <div className="sb-runtime-component-error" role="status"><strong>COMPONENT ERROR</strong><span>{this.props.componentName}</span></div> : this.props.children }
}

function RuntimeComponent({ component, layoutPosition, designAsset, tag, value, quality, chartTags, editable, reviewOnly = false, templateOnly = false, actorRole, onCommand, commandResult, onExpandChart, onOpenPopup, commandConnectionAvailable, operationMode = 'manual', onOperationModeChange, operationLockLabel = '' }) {
  const properties = component.properties || {}
  const qualityLabel = quality !== 'good' ? quality.toUpperCase() : null

  if (component.type === 'indicator-lamp') {
    const active = templateOnly ? properties.templateActive === true : evaluateRule(value, properties.rule)
    const color = active ? (properties.onColor || '#22c55e') : (properties.offColor || '#64748b')
    return (
      <div className={`sb-lamp-component quality-${quality}`} title={templateOnly ? undefined : `${tag?.name || 'Unbound'}: ${String(value ?? '--')} · ${quality}`}>
        <span
          className={`sb-runtime-lamp ${active && properties.glow !== false ? 'has-glow' : ''}`}
          style={{ '--lamp-color': color, borderRadius: properties.shape === 'square' ? '20%' : properties.shape === 'rectangle' ? '8%' : '50%' }}
        />
        <span className="sb-lamp-label">{properties.label || component.name || 'LAMP'}</span>
        <span className="sb-lamp-state">{qualityLabel || (tag || templateOnly ? (active ? 'ON' : 'OFF') : 'UNBOUND')}</span>
      </div>
    )
  }

  if (PROCESS_EQUIPMENT_TYPES.includes(component.type)) {
    return <ProcessEquipmentComponent component={component} tag={tag} value={value} quality={quality} />
  }

  if (component.type === 'pipe') {
    return <PipeComponent component={component} tag={tag} value={value} quality={quality} />
  }

  if (component.type === 'alarm') {
    return <AlarmComponent component={component} tag={tag} value={value} quality={quality} editable={editable || reviewOnly} />
  }

  if (component.type === 'value-span') {
    if (templateOnly) return <div className="sb-value-component" style={{ color: properties.textColor, background: properties.backgroundColor }}>
      <span className="sb-value-label">{properties.label || component.name}</span>
      <strong>{properties.templateValue ?? 0}</strong>
    </div>
    const displayProperties = numericDisplayProperties(tag, properties)
    const outOfRange = numericValueOutOfRange(tag, value, properties)
    const severity = outOfRange ? 'critical' : valueSeverity(value, properties)
    const color = severity === 'critical' ? properties.criticalColor : severity === 'warning' ? properties.warningColor : properties.textColor
    return (
      <div className={`sb-value-component severity-${severity} quality-${quality}`} style={{ color, background: properties.backgroundColor }} title={`${tag?.name || 'Unbound'} · ${quality}`}>
        <span className="sb-value-label">{properties.label || component.name}</span>
        <strong>{formatRuntimeValue(value, displayProperties)}</strong>
        <small>{qualityLabel || (outOfRange ? 'OUT OF RANGE' : '')}</small>
      </div>
    )
  }

  if (component.type === 'gauge') {
    return <GaugeComponent component={component} tag={tag} value={templateOnly ? properties.templateValue ?? 0 : value} quality={quality} templateOnly={templateOnly} />
  }

  if (component.type === 'tuning-slider') {
    return <TuningSlider component={component} tag={tag} value={value} quality={quality} editable={editable} actorRole={actorRole} onCommand={onCommand} commandResult={commandResult} commandConnectionAvailable={commandConnectionAvailable} operationLockLabel={operationLockLabel} />
  }

  if (component.type === 'operation-shifter') {
    return <OperationShifter component={component} tag={tag} value={value} quality={quality} editable={editable} actorRole={actorRole} onCommand={onCommand} commandResult={commandResult} commandConnectionAvailable={commandConnectionAvailable} mode={operationMode} onModeChange={onOperationModeChange} />
  }

  if (component.type === 'chart') {
    return (
      <button
        type="button"
        className="sb-chart-launcher"
        aria-label={`Open ${properties.label || component.name || 'Chart'}${chartTags?.length ? `, ${chartTags.length} series` : ''}`}
        onPointerDown={event => { if (!editable) event.stopPropagation() }}
        onClick={event => {
          if (editable) return
          event.stopPropagation()
          onExpandChart?.()
        }}
      >
        Chart
      </button>
    )
  }

  if (component.type === 'control-popup') {
    return (
      <button
        type="button"
        className="sb-control-popup-launcher"
        aria-haspopup="dialog"
        disabled={editable}
        onPointerDown={event => { if (!editable) event.stopPropagation() }}
        onClick={event => {
          if (editable) return
          event.stopPropagation()
          onOpenPopup?.(event.currentTarget)
        }}
      >
        <strong>{properties.triggerLabel || properties.label || component.name || 'OPEN CONTROLS'}</strong>
        {!templateOnly && <span>{Array.isArray(component.children) ? component.children.length : 0} CONTROLS</span>}
      </button>
    )
  }

  if (component.type === 'control-button') {
    if (templateOnly) return <div className="sb-control-component sb-wincc-template-button" style={{ '--button-color': properties.buttonColor || '#f6b73c' }}>
      <strong>{properties.label || component.name}</strong>
    </div>
    return <ControlButtonComponent component={component} tag={tag} value={value} quality={quality} editable={editable} actorRole={actorRole} onCommand={onCommand} commandResult={commandResult} commandConnectionAvailable={commandConnectionAvailable} operationLockLabel={operationLockLabel} />
  }

  if (component.type === 'text-label') {
    const fontSize = Math.max(6, Math.min(300, Number(properties.fontSize) || 32))
    const componentHeight = Math.max(1, Number(component.position?.height) || 72)
    const verticalAlign = { top: 'flex-start', middle: 'center', bottom: 'flex-end' }[properties.verticalAlign] || 'center'
    return (
      <div
        className="sb-text-component"
        style={{
          color: properties.textColor || '#dce8ef',
          background: properties.transparentBackground === false ? (properties.backgroundColor || '#101418') : 'transparent',
          fontSize: `${fontSize / componentHeight * 100}cqh`,
          fontWeight: properties.fontWeight || 700,
          fontStyle: properties.fontStyle || 'normal',
          fontFamily: properties.fontFamily || 'sans-serif',
          textAlign: properties.textAlign || 'left',
          justifyContent: verticalAlign,
        }}
      >
        <span>{properties.text || (editable ? 'NEW TEXT' : '')}</span>
      </div>
    )
  }
  if (component.type === MARKUP_TYPE) {
    const { width, height } = layoutPosition || component.position
    return <MarkupGeometry properties={properties} width={width} height={height} />
  }

  if (component.type === 'design-image') {
    if (designAsset?.loading) return <div className="sb-design-image-pending" aria-label="Loading image" />
    return designAsset?.src
      ? <div className="sb-design-image-component" style={{ opacity: properties.opacity ?? 1 }}><img src={designAsset.src} alt={editable ? component.name || designAsset.name : ''} draggable="false" style={{ objectFit: properties.objectFit || 'contain' }} /></div>
      : <div className="sb-design-image-missing" role="status">IMAGE UNAVAILABLE</div>
  }
  return <div className="sb-invalid-component">Unsupported component</div>
}

function ControlButtonComponent({ component, tag, value, quality, editable, actorRole, onCommand, commandResult, commandConnectionAvailable, operationLockLabel }) {
  const properties = component.properties || {}
  const action = properties.action || 'toggle-boolean'
  const queueRef = useRef(null)
  if (!queueRef.current) queueRef.current = createControlCommandIntentQueue({ action, currentValue: value, payload: properties.payload })
  queueRef.current.configure({ action, payload: properties.payload })
  const [queueState, setQueueState] = useState(() => queueRef.current.snapshot())
  const [commandState, setCommandState] = useState('idle')
  const resetTimerRef = useRef(null)

  useEffect(() => {
    setQueueState(queueRef.current.sync(value))
  }, [value])

  useEffect(() => () => window.clearTimeout(resetTimerRef.current), [])

  const permitted = canExecuteCommand(actorRole, properties.requiredRole)
  const admissionUi = commandUiState({
    tag,
    quality,
    editable,
    hasCommandHandler: Boolean(onCommand),
    permitted,
    connectionAvailable: commandConnectionAvailable,
    commandState: 'idle',
    interlockLabel: operationLockLabel,
  })
  const visibleCommandState = queueState.inFlight ? 'requested' : commandResult?.status || commandState
  const presentation = commandStatusPresentation(visibleCommandState)
  const statusLabel = admissionUi.disabled ? admissionUi.label : queueState.queued ? 'QUEUED' : presentation.label

  const dispatchQueuedCommands = async initialIntent => {
    let intent = initialIntent
    let terminalState = 'failed'
    while (intent.kind === 'dispatch') {
      setCommandState('requested')
      let result
      try {
        result = await onCommand(component, tag, intent.value, { clientIntentAt: intent.intentAt })
        terminalState = result?.status || (result?.ok ? 'acknowledged' : 'failed')
      } catch {
        result = { ok: false, status: 'failed' }
        terminalState = 'failed'
      }
      intent = queueRef.current.settle(result)
      setQueueState(intent.state)
    }
    setCommandState(terminalState)
    window.clearTimeout(resetTimerRef.current)
    resetTimerRef.current = window.setTimeout(() => setCommandState('idle'), commandResultRetentionMs(terminalState))
  }

  const runCommand = event => {
    event.stopPropagation()
    if (admissionUi.disabled) return
    const clientIntentAt = Date.now()
    if (properties.confirmation === 'single' && !window.confirm(`Send command “${properties.label || component.name}”?`)) return
    const intent = queueRef.current.press(value, { intentAt: clientIntentAt })
    setQueueState(intent.state)
    if (intent.kind === 'dispatch') void dispatchQueuedCommands(intent)
  }

  return (
    <button type="button" className={`sb-control-component state-${statusLabel.toLowerCase().replaceAll(' ', '-')}`} style={{ '--button-color': properties.buttonColor || '#f6b73c' }} disabled={admissionUi.disabled} onClick={runCommand}>
      <strong>{queueState.queued ? 'QUEUED…' : queueState.inFlight ? 'SENDING…' : properties.label || component.name}</strong>
      <span>{statusLabel}</span>
    </button>
  )
}

function ProcessEquipmentComponent({ component, tag, value, quality }) {
  const properties = component.properties || {}
  const active = Boolean(tag) && quality === 'good' && evaluateRule(value, properties.rule)
  const stateLabel = !tag
    ? 'UNBOUND'
    : quality !== 'good'
      ? quality.toUpperCase()
      : active
        ? properties.activeText || (component.type === 'valve' ? 'OPEN' : 'RUNNING')
        : properties.inactiveText || (component.type === 'valve' ? 'CLOSED' : 'STOPPED')
  const className = [
    'sb-process-equipment',
    `type-${component.type}`,
    active ? 'is-active' : 'is-idle',
    active && properties.glow !== false ? 'has-glow' : '',
    active && properties.animate !== false ? 'is-animated' : '',
    component.type === 'valve' && properties.orientation === 'vertical' ? 'is-vertical' : '',
    `quality-${quality}`,
  ].filter(Boolean).join(' ')
  return (
    <div
      className={className}
      role="status"
      aria-label={`${properties.label || component.name}: ${stateLabel}`}
      title={`${tag?.name || 'Unbound'}: ${String(value ?? '--')} · ${quality}`}
      style={{
        '--equipment-color': active ? properties.activeColor || '#22c55e' : properties.idleColor || '#64748b',
        '--equipment-active-color': properties.activeColor || '#22c55e',
      }}
    >
      <svg viewBox="0 0 180 100" aria-hidden="true">
        {component.type === 'valve' && <ValveSymbol />}
        {component.type === 'motor' && <MotorSymbol />}
        {component.type === 'pump' && <PumpSymbol />}
        {component.type === 'fan' && <FanSymbol />}
      </svg>
      <span className="sb-equipment-caption"><strong>{properties.label || component.name}</strong><small>{stateLabel}</small></span>
    </div>
  )
}

function ValveSymbol() {
  return (
    <g className="sb-equipment-orientation">
      <path className="sb-equipment-pipe" d="M8 51h47m70 0h47" />
      <path className="sb-equipment-body" d="M55 25l35 26-35 25zm70 0L90 51l35 25z" />
      <path className="sb-equipment-detail" d="M90 49V16m-18 0h36" />
      <rect className="sb-equipment-actuator" x="74" y="7" width="32" height="15" rx="2" />
    </g>
  )
}

function MotorSymbol() {
  return (
    <>
      <path className="sb-equipment-pipe" d="M137 49h35" />
      <path className="sb-equipment-base" d="M45 78h90m-77 0v9m64-9v9" />
      <rect className="sb-equipment-body" x="43" y="22" width="96" height="57" rx="8" />
      <path className="sb-equipment-detail" d="M56 29v43m14-43v43m50-43v43" />
      <g className="sb-equipment-motion"><circle cx="91" cy="50" r="20" /><path d="M91 30v8m0 24v8m-20-20h8m24 0h8" /></g>
      <text className="sb-equipment-letter" x="91" y="56">M</text>
    </>
  )
}

function PumpSymbol() {
  return (
    <>
      <path className="sb-equipment-pipe" d="M8 57h42m80 0h42m-42 0V20h30" />
      <circle className="sb-equipment-body" cx="90" cy="57" r="40" />
      <g className="sb-equipment-motion"><path d="M70 70c4-27 34-33 47-12-18-8-28 4-29 17z" /><circle cx="90" cy="57" r="6" /></g>
      <path className="sb-equipment-base" d="M57 91h67" />
    </>
  )
}

function FanSymbol() {
  return (
    <>
      <circle className="sb-equipment-body" cx="90" cy="50" r="43" />
      <g className="sb-equipment-motion">
        <path d="M90 48c-8-15-5-30 8-34 12 11 10 25-3 37z" />
        <path d="M92 50c15-8 30-5 34 8-11 12-25 10-37-3z" />
        <path d="M90 52c8 15 5 30-8 34-12-11-10-25 3-37z" />
        <path d="M88 50c-15 8-30 5-34-8 11-12 25-10 37 3z" />
      </g>
      <circle className="sb-equipment-hub" cx="90" cy="50" r="7" />
      <path className="sb-equipment-base" d="M61 94h58" />
    </>
  )
}

function PipeComponent({ component, tag, value, quality }) {
  const properties = component.properties || {}
  const active = Boolean(tag) && quality === 'good' && evaluateRule(value, properties.rule)
  const stateLabel = !tag ? 'UNBOUND' : quality !== 'good' ? quality.toUpperCase() : active ? properties.activeText || 'FLOW ACTIVE' : properties.inactiveText || 'NO FLOW'
  const className = [
    'sb-pipe-component',
    active ? 'is-active' : 'is-idle',
    active && properties.glow !== false ? 'has-glow' : '',
    active && properties.animate !== false ? 'is-animated' : '',
    properties.direction === 'reverse' ? 'is-reverse' : '',
    `quality-${quality}`,
  ].filter(Boolean).join(' ')
  return (
    <div
      className={className}
      role="status"
      aria-label={`${properties.label || component.name}: ${stateLabel}`}
      title={`${tag?.name || 'Unbound'}: ${String(value ?? '--')} · ${quality}`}
      style={{
        '--pipe-color': active ? properties.activeColor || '#20c4d9' : properties.idleColor || '#475569',
        '--pipe-active-color': properties.activeColor || '#20c4d9',
      }}
    >
      <svg viewBox="0 0 300 54" preserveAspectRatio="none" aria-hidden="true">
        <path className="sb-pipe-casing" d="M5 27h290" />
        <path className="sb-pipe-fill" d="M5 27h290" />
        <path className="sb-pipe-stream" d="M5 27h290" />
      </svg>
      <span className="sb-pipe-caption"><strong>{properties.label || component.name}</strong><small><i aria-hidden="true" />{stateLabel}</small></span>
    </div>
  )
}

export function AlarmComponent({ component, tag, value, quality = 'good', editable = false }) {
  const alarm = evaluateAlarmState({ tag, value, quality, properties: component.properties })
  const label = component.properties?.label || component.name || 'ALARM'
  const tone = useAlarmTone({
    active: alarm.active,
    enabled: !editable && alarm.presentation === 'buzzer' && alarm.soundEnabled,
    frequencyHz: alarm.frequencyHz,
    volume: alarm.volume,
    pulseMs: alarm.pulseMs,
  })
  const className = [
    'sb-alarm-component',
    `is-${alarm.presentation}`,
    alarm.active ? 'is-active' : 'is-idle',
    alarm.active && alarm.flash ? 'is-flashing' : '',
    `quality-${quality}`,
  ].filter(Boolean).join(' ')
  return (
    <div
      className={className}
      role="status"
      title={`${tag?.name || 'Unbound'}: ${String(value ?? '--')} · ${quality}`}
      style={{ '--alarm-active-color': alarm.activeColor, '--alarm-idle-color': alarm.idleColor }}
    >
      {alarm.presentation === 'lamp' ? (
        <span className="sb-alarm-beacon" aria-hidden="true"><i className="sb-alarm-beacon-cap" /><i className="sb-alarm-beacon-light" /><i className="sb-alarm-beacon-base" /></span>
      ) : (
        <span className="sb-alarm-buzzer" aria-hidden="true">
          <svg viewBox="0 0 100 80"><path className="sb-alarm-speaker" d="M15 31h18l22-18v54L33 49H15z" /><path className="sb-alarm-wave wave-one" d="M64 29c8 7 8 15 0 22" /><path className="sb-alarm-wave wave-two" d="M73 19c15 13 15 29 0 42" /></svg>
        </span>
      )}
      <span className="sb-alarm-label">{label}</span>
      <strong className="sb-alarm-state">{alarm.stateLabel}</strong>
      {!editable && alarm.presentation === 'buzzer' && alarm.active && alarm.soundEnabled && (
        <button
          type="button"
          className="sb-alarm-silence"
          aria-pressed={tone.silenced}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); tone.setSilenced(current => !current) }}
        >
          {tone.silenced ? 'SOUND OFF' : 'SILENCE'}
        </button>
      )}
    </div>
  )
}

function useAlarmTone({ active, enabled, frequencyHz, volume, pulseMs }) {
  const [silenced, setSilenced] = useState(false)
  useEffect(() => {
    if (!active) setSilenced(false)
  }, [active])
  useEffect(() => {
    if (!active || !enabled || silenced || typeof window === 'undefined') return undefined
    const AudioContextConstructor = window.AudioContext || window.webkitAudioContext
    if (!AudioContextConstructor) return undefined
    let audioContext
    let oscillator
    let gain
    let intervalId
    let disposed = false
    const resume = () => { if (!disposed && audioContext?.state === 'suspended') audioContext.resume().catch(() => {}) }
    try {
      audioContext = new AudioContextConstructor()
      oscillator = audioContext.createOscillator()
      gain = audioContext.createGain()
      oscillator.type = 'square'
      oscillator.frequency.setValueAtTime(frequencyHz, audioContext.currentTime)
      gain.gain.setValueAtTime(volume, audioContext.currentTime)
      oscillator.connect(gain)
      gain.connect(audioContext.destination)
      oscillator.start()
      let audible = true
      intervalId = window.setInterval(() => {
        if (audioContext.state === 'closed') return
        audible = !audible
        gain.gain.setTargetAtTime(audible ? volume : 0.0001, audioContext.currentTime, 0.015)
      }, pulseMs)
      window.addEventListener('pointerdown', resume, { passive: true })
      window.addEventListener('keydown', resume)
      resume()
    } catch {
      return undefined
    }
    return () => {
      disposed = true
      window.clearInterval(intervalId)
      window.removeEventListener('pointerdown', resume)
      window.removeEventListener('keydown', resume)
      try { oscillator?.stop() } catch {}
      audioContext?.close().catch(() => {})
    }
  }, [active, enabled, frequencyHz, pulseMs, silenced, volume])
  return { silenced, setSilenced }
}

export function GaugeComponent({ component, tag, value, quality = 'good', templateOnly = false }) {
  const properties = component.properties || {}
  const range = resolveNumericRange(tag, properties, 'display')
  const zones = resolveGaugeZones(range, properties)
  const resolvedProperties = { ...numericDisplayProperties(tag, properties), suffix: numericDisplayUnit(tag, properties), min: range.min, max: range.max, ...zones }
  const state = gaugeValueState(value, resolvedProperties)
  const ticks = gaugeTicks(resolvedProperties)
  const lowEndAngle = gaugeAngleFor(state.lowZoneEnd, resolvedProperties)
  const highStartAngle = gaugeAngleFor(state.highZoneStart, resolvedProperties)
  const unit = resolvedProperties.suffix || ''
  const label = properties.label || component.name || 'GAUGE'
  const status = templateOnly ? '' : !tag ? 'UNBOUND' : quality !== 'good' ? String(quality).toUpperCase() : ''
  const ariaValue = `${label}: ${state.display}${unit ? ` ${unit}` : ''}${status ? `, ${status}` : ''}`
  return (
    <div
      className={`sb-gauge-component quality-${quality} ${state.valid ? '' : 'is-invalid'}`}
      style={{
        '--gauge-low': properties.lowColor || '#38bdf8',
        '--gauge-normal': properties.normalColor || '#a9bec7',
        '--gauge-high': properties.highColor || '#fb7185',
        '--gauge-needle': properties.needleColor || '#ff4b1f',
        '--gauge-face': properties.faceColor || '#d8e4e8',
        '--gauge-text': properties.textColor || '#263b45',
      }}
      title={templateOnly ? undefined : `${tag?.name || 'Unbound'} · ${quality}`}
    >
      <svg viewBox="0 0 200 200" role="img" aria-label={ariaValue} preserveAspectRatio="xMidYMid meet">
        <circle className="sb-gauge-shadow" cx="100" cy="100" r="96" />
        <circle className="sb-gauge-face" cx="100" cy="100" r="93" />
        <path className="sb-gauge-track" d={gaugeArcPath(100, 100, 78, GAUGE_START_ANGLE, GAUGE_START_ANGLE + GAUGE_SWEEP_ANGLE)} />
        <path className="sb-gauge-zone is-low" d={gaugeArcPath(100, 100, 78, GAUGE_START_ANGLE, lowEndAngle)} />
        <path className="sb-gauge-zone is-normal" d={gaugeArcPath(100, 100, 78, lowEndAngle, highStartAngle)} />
        <path className="sb-gauge-zone is-high" d={gaugeArcPath(100, 100, 78, highStartAngle, GAUGE_START_ANGLE + GAUGE_SWEEP_ANGLE)} />
        <g className="sb-gauge-ticks" aria-hidden="true">
          {ticks.map(tick => {
            const outer = gaugePoint(100, 100, 84, tick.angle)
            const inner = gaugePoint(100, 100, 70, tick.angle)
            const text = gaugePoint(100, 100, 59, tick.angle)
            return <g key={`${tick.value}-${tick.angle}`}><line x1={inner.x} y1={inner.y} x2={outer.x} y2={outer.y} /><text x={text.x} y={text.y}>{tick.label}</text></g>
          })}
        </g>
        <text className="sb-gauge-label" x="100" y="81">{label}</text>
        <g className="sb-gauge-needle" style={{ transform: `rotate(${state.angle}deg)` }} aria-hidden="true">
          <line x1="94" y1="100" x2="163" y2="100" />
        </g>
        <circle className="sb-gauge-hub-outer" cx="100" cy="100" r="8" />
        <circle className="sb-gauge-hub-inner" cx="100" cy="100" r="4.5" />
        <text className="sb-gauge-unit" x="100" y="132">{unit}</text>
        {properties.showDigital !== false && <g className="sb-gauge-digital"><rect x="67" y="143" width="66" height="24" rx="4" /><text x="100" y="160">{state.display}</text></g>}
        {status && <text className="sb-gauge-quality" x="100" y="181">{status}</text>}
      </svg>
    </div>
  )
}

function ControlPopupDialog({ component, templateOnly, childComponents, tags, values, qualities, actorRole, onCommand, commandResults, commandConnectionAvailable, operationModes, onOperationModeChange, operationLockFor, onClose }) {
  const dialogRef = useRef(null)
  const closeRef = useRef(null)
  const properties = component.properties || {}
  const columns = Math.max(1, Math.min(3, Number(properties.columns) || 2))

  useEffect(() => { closeRef.current?.focus() }, [])
  useEffect(() => {
    const closeOnEscape = event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', closeOnEscape)
    return () => window.removeEventListener('keydown', closeOnEscape)
  }, [onClose])

  const trapFocus = event => {
    if (event.key !== 'Tab') return
    const focusable = [...(dialogRef.current?.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])') || [])]
    if (!focusable.length) return
    const first = focusable[0]
    const last = focusable.at(-1)
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus() }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() }
  }

  return (
    <div
      className="sb-control-popup-backdrop"
      onPointerDown={event => {
        event.stopPropagation()
        if (!templateOnly && event.target === event.currentTarget && properties.closeOnBackdrop !== false) onClose()
      }}
    >
      <section
        ref={dialogRef}
        className="sb-control-popup-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={properties.label || component.name || 'Controls'}
        style={{ '--popup-columns': columns, '--popup-width': `${Math.max(360, Math.min(1200, Number(properties.dialogWidth) || 720))}px` }}
        onKeyDown={trapFocus}
        onPointerDown={event => event.stopPropagation()}
      >
        <header>
          <div>{!templateOnly && <span>OPERATOR CONTROL MENU</span>}<strong>{properties.label || component.name || 'CONTROLS'}</strong></div>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close control menu">× Close</button>
        </header>
        <div className="sb-control-popup-grid">
          {childComponents.map(child => {
            const tag = tags.get(child.binding?.tagId)
            const observedTagId = componentObservedTagId(child)
            const quality = qualities[observedTagId] || 'good'
            return (
              <div className={`sb-control-popup-item type-${child.type}`} key={child.id}>
                <RuntimeComponentBoundary componentName={child.name}>
                  <RuntimeComponent
                    component={child}
                    tag={tag}
                    value={values[observedTagId]}
                    quality={quality}
                    chartTags={[]}
                    editable={false}
                    templateOnly={templateOnly}
                    actorRole={actorRole}
                    onCommand={onCommand}
                    commandResult={commandResults[child.id]}
                    commandConnectionAvailable={commandConnectionAvailable}
                    operationMode={operationModes[child.id] || 'manual'}
                    onOperationModeChange={mode => onOperationModeChange(child.id, mode)}
                    operationLockLabel={operationLockFor(child.id)}
                  />
                </RuntimeComponentBoundary>
              </div>
            )
          })}
          {childComponents.length === 0 && <div className="sb-control-popup-empty"><strong>{templateOnly ? 'NO WIDGETS' : 'NO CONTROLS'}</strong><span>{templateOnly ? 'Add a widget in Builder.' : 'Add a Button or Slider in Builder.'}</span></div>}
        </div>
      </section>
    </div>
  )
}

function ExpandedChart({ component, tags, histories, historyStorage, onLoadHistory, onClose }) {
  const closeRef = useRef(null)
  const rangeMenuRef = useRef(null)
  const rangeMenuListRef = useRef(null)
  const rangeTriggerRef = useRef(null)
  const abortRef = useRef(null)
  const cacheRef = useRef(new Map())
  const requestIdRef = useRef(0)
  const [rangeId, setRangeId] = useState('live')
  const [rangeMenuOpen, setRangeMenuOpen] = useState(false)
  const [rangeBounds, setRangeBounds] = useState(null)
  const [loadedHistory, setLoadedHistory] = useState(null)
  const [loading, setLoading] = useState(false)
  const [historyError, setHistoryError] = useState('')
  const tagIds = useMemo(() => tags.map(tag => tag.id), [tags])
  const tagKey = tagIds.join(',')
  useEffect(() => { closeRef.current?.focus() }, [])
  useEffect(() => () => abortRef.current?.abort(), [])
  useEffect(() => {
    if (!rangeMenuOpen) return undefined
    const closeMenu = event => {
      if (!rangeMenuRef.current?.contains(event.target)) setRangeMenuOpen(false)
    }
    document.addEventListener('pointerdown', closeMenu)
    const activeOption = rangeMenuListRef.current?.querySelector('.is-active')
    activeOption?.scrollIntoView({ block: 'nearest' })
    return () => document.removeEventListener('pointerdown', closeMenu)
  }, [rangeMenuOpen])

  const selectRange = async (nextRangeId, { force = false } = {}) => {
    setRangeId(nextRangeId)
    setHistoryError('')
    if (nextRangeId === 'live') {
      abortRef.current?.abort()
      setLoading(false)
      setRangeBounds(null)
      setLoadedHistory(null)
      return
    }
    const bounds = chartRangeBounds(nextRangeId)
    if (!bounds) return
    setRangeBounds(bounds)
    if (!historyStorage?.enabled || typeof onLoadHistory !== 'function') {
      setLoadedHistory(null)
      setLoading(false)
      return
    }

    const cacheKey = `${tagKey}:${nextRangeId}`
    const cached = cacheRef.current.get(cacheKey)
    if (!force && cached && Date.now() - cached.loadedAt < 60_000) {
      setLoadedHistory(cached.result)
      setRangeBounds(resultBounds(cached.result, bounds))
      setLoading(false)
      return
    }

    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const requestId = ++requestIdRef.current
    setLoading(true)
    try {
      const result = await onLoadHistory({
        tagIds,
        from: bounds.from,
        to: bounds.to,
        targetPoints: DEFAULT_CHART_TARGET_POINTS,
        signal: controller.signal,
      })
      if (controller.signal.aborted || requestId !== requestIdRef.current) return
      const normalizedResult = { ...result, history: seedRuntimeHistory({}, result.history || {}) }
      cacheRef.current.set(cacheKey, { result: normalizedResult, loadedAt: Date.now() })
      setLoadedHistory(normalizedResult)
      setRangeBounds(resultBounds(normalizedResult, bounds))
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') return
      setLoadedHistory(null)
      setHistoryError(error?.message || 'Historical telemetry is unavailable.')
    } finally {
      if (requestId === requestIdRef.current) setLoading(false)
    }
  }

  const preset = chartRangePreset(rangeId)
  const latestTimestamp = latestHistoryTimestamp(histories, tagIds)
  const activeRange = useMemo(() => preset && rangeBounds
    ? {
        to: Math.max(rangeBounds.to, latestTimestamp || rangeBounds.to),
        from: Math.max(rangeBounds.from, Math.max(rangeBounds.to, latestTimestamp || rangeBounds.to) - preset.durationMs),
      }
    : null, [latestTimestamp, preset, rangeBounds])
  const displayHistories = useMemo(() => loadedHistory?.history
    ? mergeHistoricalWithLive(loadedHistory.history, histories, Date.parse(loadedHistory.range?.to), loadedHistory.resolutionMs)
    : histories, [histories, loadedHistory])
  const chartProperties = useMemo(() => activeRange
    ? { ...component.properties, historyLimit: 2000, range: activeRange }
    : component.properties, [activeRange, component.properties])
  const chartTitle = component.properties?.label || component.name || 'Telemetry Chart'
  const archiveAvailable = historyStorage?.enabled === true
  const activeRangeLabel = rangeId === 'live' ? 'LIVE' : preset?.label || rangeId
  const exportData = useMemo(() => createChartExportData({
    title: chartTitle,
    rangeLabel: activeRangeLabel,
    tags,
    histories: displayHistories,
    properties: chartProperties,
    exportedAt: 0,
  }), [activeRangeLabel, chartProperties, chartTitle, displayHistories, tags])
  const downloadChart = format => {
    const currentExport = { ...exportData, exportedAt: Date.now() }
    if (format === 'xlsx') {
      downloadBrowserFile(
        chartExportFileName(currentExport, 'xlsx'),
        new Blob([chartExportWorkbook(currentExport)], { type: CHART_XLSX_MIME_TYPE }),
      )
      return
    }
    downloadBrowserFile(
      chartExportFileName(currentExport, 'csv'),
      new Blob([chartExportCsv(currentExport)], { type: 'text/csv;charset=utf-8' }),
    )
  }
  const status = loading
    ? 'LOADING HISTORICAL DATA…'
    : historyError
      ? `SESSION FALLBACK · ${historyError}`
      : rangeId === 'live'
        ? historyStorageLabel(historyStorage)
        : loadedHistory
          ? `${preset?.label || rangeId} · ${formatResolution(loadedHistory.resolutionMs)} BUCKETS`
          : `${preset?.label || rangeId} · SESSION DATA ONLY`
  return (
    <section className="sb-chart-fullscreen" role="dialog" aria-modal="true" aria-label={component.properties?.label || component.name || 'Telemetry chart'} onPointerDown={event => event.stopPropagation()}>
      <header>
        <div>
          <span>{rangeId === 'live' ? 'LIVE TELEMETRY' : 'HISTORICAL TELEMETRY'} · {status}</span>
          <strong>{component.properties?.label || component.name || 'TELEMETRY CHART'}</strong>
        </div>
        <button ref={closeRef} type="button" onClick={onClose} aria-label="Minimize chart" title="Minimize chart"><span aria-hidden="true">—</span></button>
      </header>
      <div className="sb-chart-history-toolbar" aria-label="Chart time range">
        <div
          className="sb-chart-range-dropdown"
          ref={rangeMenuRef}
          onKeyDown={event => {
            if (event.key !== 'Escape' || !rangeMenuOpen) return
            event.stopPropagation()
            setRangeMenuOpen(false)
            rangeTriggerRef.current?.focus()
          }}
        >
          <button
            ref={rangeTriggerRef}
            type="button"
            className={`sb-chart-range-trigger${rangeMenuOpen ? ' is-open' : ''}`}
            aria-haspopup="menu"
            aria-expanded={rangeMenuOpen}
            onClick={() => setRangeMenuOpen(open => !open)}
          >
            <span>Time range</span>
            <strong>{activeRangeLabel}</strong>
            <i aria-hidden="true" />
          </button>
          {rangeMenuOpen && (
            <div
              className="sb-chart-range-menu"
              role="menu"
              aria-label="Select chart time range"
            >
              <div className="sb-chart-range-options" ref={rangeMenuListRef}>
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={rangeId === 'live'}
                  className={rangeId === 'live' ? 'is-active' : ''}
                  onClick={() => { setRangeMenuOpen(false); void selectRange('live') }}
                >
                  <span>LIVE</span><small>Realtime session</small>
                </button>
                {CHART_RANGE_PRESETS.map(range => (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={rangeId === range.id}
                    key={range.id}
                    className={rangeId === range.id ? 'is-active' : ''}
                    onClick={() => { setRangeMenuOpen(false); void selectRange(range.id) }}
                  >
                    <span>{range.label}</span><small>Historical range</small>
                  </button>
                ))}
              </div>
              {rangeId !== 'live' && archiveAvailable && (
                <button
                  type="button"
                  className="sb-chart-history-refresh"
                  disabled={loading}
                  onClick={() => { setRangeMenuOpen(false); void selectRange(rangeId, { force: true }) }}
                >
                  ↻ Refresh {activeRangeLabel}
                </button>
              )}
            </div>
          )}
        </div>
        <div className="sb-chart-export-actions" aria-label="Download chart data">
          <button type="button" disabled={loading || exportData.rows.length === 0} onClick={() => downloadChart('csv')}>Download CSV</button>
          <button type="button" disabled={loading || exportData.rows.length === 0} onClick={() => downloadChart('xlsx')}>Download Excel</button>
        </div>
      </div>
      <TelemetryChart tags={tags} histories={displayHistories} properties={chartProperties} />
    </section>
  )
}

function downloadBrowserFile(fileName, blob) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.rel = 'noopener'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function historyStorageLabel(storage) {
  if (storage?.state === 'ready') return 'ARCHIVE READY'
  if (storage?.state === 'degraded') return 'ARCHIVE DEGRADED'
  if (storage?.state === 'configured') return 'ARCHIVE CONFIGURED'
  return 'SESSION ONLY'
}

function withCurrentChartSamples(component, histories, values, qualities) {
  const next = { ...histories }
  const now = Date.now()
  for (const tagId of component.binding?.tagIds || []) {
    if (next[tagId]?.length || !Number.isFinite(Number(values[tagId]))) continue
    next[tagId] = [{ timestamp: now, value: Number(values[tagId]), quality: qualities[tagId] || 'good', sequence: null }]
  }
  return next
}

function resultBounds(result, fallback) {
  const from = Date.parse(result?.range?.from)
  const to = Date.parse(result?.range?.to)
  return Number.isFinite(from) && Number.isFinite(to) && from < to ? { ...fallback, from, to } : fallback
}

function latestHistoryTimestamp(histories, tagIds) {
  return tagIds.reduce((latest, tagId) => Math.max(latest, Number(histories[tagId]?.at(-1)?.timestamp) || 0), 0)
}

function mergeHistoricalWithLive(persisted, live, archivedTo, resolutionMs) {
  const next = { ...persisted }
  const overlapMs = Math.max(30_000, Number(resolutionMs) * 2 || 0)
  const liveFrom = Number.isFinite(archivedTo) ? archivedTo - overlapMs : Number.NEGATIVE_INFINITY
  for (const [tagId, points] of Object.entries(live || {})) {
    const merged = [...(persisted[tagId] || []), ...points.filter(point => Number(point?.timestamp) >= liveFrom)]
    const unique = new Map()
    for (const point of merged) {
      const timestamp = Number(point?.timestamp)
      if (Number.isFinite(timestamp)) unique.set(timestamp, point)
    }
    next[tagId] = [...unique.values()].sort((left, right) => left.timestamp - right.timestamp).slice(-2000)
  }
  return next
}

function formatResolution(value) {
  const milliseconds = Number(value)
  if (!Number.isFinite(milliseconds) || milliseconds < 1_000) return 'RAW'
  if (milliseconds < 60_000) return `${milliseconds / 1_000} s`
  if (milliseconds < 3_600_000) return `${milliseconds / 60_000} min`
  if (milliseconds < 86_400_000) return `${milliseconds / 3_600_000} h`
  return `${milliseconds / 86_400_000} d`
}

function OperationShifter({ component, tag, quality, editable, actorRole, onCommand, commandResult, commandConnectionAvailable, mode, onModeChange }) {
  const properties = component.properties || {}
  const sequence = Array.isArray(properties.autoSequence) ? properties.autoSequence : []
  const [enabledStepIds, setEnabledStepIds] = useState(() => new Set(sequence.filter(step => step.enabled !== false).map(step => step.id)))
  const [commandState, setCommandState] = useState('idle')
  const [menuOpen, setMenuOpen] = useState(false)
  const shifterRef = useRef(null)
  const visibleCommandState = commandResult?.status || commandState
  const permitted = canExecuteCommand(actorRole, properties.requiredRole)
  const commandUi = commandUiState({
    tag,
    quality,
    editable,
    hasCommandHandler: Boolean(onCommand),
    permitted,
    connectionAvailable: commandConnectionAvailable,
    commandState: visibleCommandState,
  })

  useEffect(() => {
    setEnabledStepIds(previous => new Set(sequence.filter(step => step.enabled !== false && (previous.has(step.id) || !previous.size)).map(step => step.id)))
  }, [component.id, properties.autoSequence])

  useEffect(() => {
    if (!menuOpen) return undefined
    const closeOnOutsidePointer = event => {
      if (!shifterRef.current?.contains(event.target)) setMenuOpen(false)
    }
    const closeOnEscape = event => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('pointerdown', closeOnOutsidePointer)
    document.addEventListener('keydown', closeOnEscape)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer)
      document.removeEventListener('keydown', closeOnEscape)
    }
  }, [menuOpen])

  useEffect(() => {
    if (editable || commandUi.disabled) setMenuOpen(false)
  }, [editable, commandUi.disabled])

  const shift = async nextMode => {
    if (commandUi.disabled || nextMode === mode) return
    if (nextMode === 'auto' && enabledStepIds.size === 0) return
    const question = nextMode === 'reset'
      ? `RESET “${properties.label || component.name}”? The active sequence will stop and outputs should enter their configured steady state.`
      : `Switch “${properties.label || component.name}” to ${nextMode.toUpperCase()} mode?`
    if (properties.confirmation === 'single' && !window.confirm(question)) return
    setCommandState('requested')
    let terminalState = 'failed'
    try {
      const result = await onCommand(component, tag, { mode: nextMode, enabledStepIds: [...enabledStepIds] })
      terminalState = result?.status || (result?.ok ? 'acknowledged' : 'failed')
      if (result?.ok) onModeChange?.(nextMode)
    } catch {
      terminalState = 'failed'
    }
    setCommandState(terminalState)
    window.setTimeout(() => setCommandState('idle'), commandResultRetentionMs(terminalState))
  }

  const modeColors = {
    auto: properties.autoColor || '#22c55e',
    manual: properties.manualColor || '#3b82f6',
    reset: properties.resetColor || '#ef4444',
  }
  const modes = [['auto', modeColors.auto], ['manual', modeColors.manual], ['reset', modeColors.reset]]
  const statusLabel = isPendingCommandStatus(visibleCommandState) ? 'SHIFTING…' : mode.toUpperCase()

  return (
    <div ref={shifterRef} className={`sb-operation-shifter mode-${mode} state-${visibleCommandState} ${menuOpen ? 'is-open' : ''}`} style={{
      '--active-mode-color': modeColors[mode] || modeColors.manual,
      '--shifter-dark-bg': properties.darkButtonBackground || '#151719',
      '--shifter-dark-text': properties.darkButtonText || '#f0f3f4',
      '--shifter-dark-border': properties.darkButtonBorder || '#3d4246',
      '--shifter-light-bg': properties.lightButtonBackground || '#e9ece9',
      '--shifter-light-text': properties.lightButtonText || '#172229',
      '--shifter-light-border': properties.lightButtonBorder || '#747f85',
    }}>
      <button
        type="button"
        className="sb-operation-shifter-trigger"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={`${properties.label || component.name}: ${statusLabel}`}
        disabled={!editable && commandUi.disabled}
        onPointerDown={event => { if (!editable) event.stopPropagation() }}
        onClick={event => {
          if (editable) return
          event.stopPropagation()
          setMenuOpen(open => !open)
        }}
      >
        <strong>{properties.label || component.name}</strong>
        <span>{statusLabel}</span>
      </button>
      {menuOpen && (
        <div className="sb-operation-shifter-menu" role="menu" aria-label="Operation mode" onPointerDown={event => event.stopPropagation()}>
          {modes.map(([nextMode, color]) => (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={mode === nextMode}
              key={nextMode}
              className={`sb-operation-mode-option ${mode === nextMode ? 'is-active' : ''}`}
              style={{ '--mode-color': color }}
              disabled={commandUi.disabled || (nextMode === 'auto' && enabledStepIds.size === 0)}
              title={nextMode === 'auto' && enabledStepIds.size === 0 ? 'Configure at least one enabled AUTO sequence step in Builder.' : undefined}
              onClick={event => {
                event.stopPropagation()
                setMenuOpen(false)
                void shift(nextMode)
              }}
            >
              {nextMode.toUpperCase()}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function TuningSlider({ component, tag, value, quality, editable, actorRole, onCommand, commandResult, commandConnectionAvailable, operationLockLabel = '' }) {
  const properties = component.properties || {}
  const range = resolveNumericRange(tag, properties, 'write')
  const engineering = numericEngineering(tag)
  const min = range.min
  const max = range.max
  const step = range.step
  const decimals = Math.max(0, Math.min(8, Number.parseInt(properties.decimals ?? engineering.decimals, 10) || 0))
  const unit = properties.suffix || engineering.unit || ''
  const liveValue = Number.isFinite(Number(value)) ? Number(value) : null
  const [draft, setDraft] = useState(() => normalizeTuningValue(liveValue ?? min, min, max, step))
  const [dirty, setDirty] = useState(false)
  const [editing, setEditing] = useState(false)
  const [commandState, setCommandState] = useState('idle')
  const [appliedTarget, setAppliedTarget] = useState(null)
  const visibleCommandState = commandResult?.status || commandState
  const permitted = canExecuteCommand(actorRole, properties.requiredRole)
  const commandUi = commandUiState({
    tag,
    quality,
    editable,
    hasCommandHandler: Boolean(onCommand),
    permitted,
    connectionAvailable: commandConnectionAvailable,
    commandState: visibleCommandState,
    interlockLabel: operationLockLabel,
  })
  const targetPending = appliedTarget !== null
    && liveValue !== null
    && Math.abs(liveValue - appliedTarget) > Math.max(step / 2, 1e-7)
  const tuningUi = tuningInteractionState({ dirty, editing, commandState: visibleCommandState, fallbackLabel: targetPending ? 'RAMPING' : commandUi.label })
  const progressPercent = max === min ? 0 : Math.min(100, Math.max(0, ((draft - min) / (max - min)) * 100))

  useEffect(() => {
    if (!tuningUi.syncFromLive || targetPending) return
    setDraft(normalizeTuningValue(liveValue ?? min, min, max, step))
  }, [liveValue, min, max, step, targetPending, tuningUi.syncFromLive])

  useEffect(() => {
    if (appliedTarget === null || liveValue === null || targetPending) return
    setAppliedTarget(null)
  }, [appliedTarget, liveValue, targetPending])

  const updateDraft = event => {
    event.stopPropagation()
    setDraft(normalizeTuningValue(event.currentTarget.value, min, max, step))
    setDirty(true)
    setCommandState('idle')
  }
  const beginEditing = event => {
    event.stopPropagation()
    setEditing(true)
  }
  const finishEditing = event => {
    event.stopPropagation()
    setEditing(false)
  }
  const apply = async event => {
    event.stopPropagation()
    if (commandUi.disabled || !dirty) return
    if (properties.confirmation === 'single' && !window.confirm(`Apply ${formatTuningValue(draft, decimals)}${unit} to “${properties.label || component.name}”?`)) return
    setCommandState('requested')
    let terminalState = 'failed'
    try {
      const result = await onCommand(component, tag, draft)
      terminalState = result?.status || (result?.ok ? 'acknowledged' : 'failed')
      if (result?.ok) {
        setAppliedTarget(draft)
        setDirty(false)
        setEditing(false)
      }
    } catch {
      terminalState = 'failed'
    }
    setCommandState(terminalState)
    window.setTimeout(() => setCommandState('idle'), commandResultRetentionMs(terminalState))
  }

  return (
    <div className={`sb-tuning-component state-${visibleCommandState} quality-${quality} ${editing ? 'is-editing' : ''} ${dirty ? 'is-dirty' : ''}`} style={{ '--tuning-accent': properties.accentColor || '#20c4d9' }}>
      <div className="sb-tuning-head">
        <span><strong>{properties.label || component.name || 'SETPOINT'}</strong><small>{tag?.name || 'UNBOUND'}</small></span>
        <span className="sb-tuning-value">{formatTuningValue(draft, decimals)}<small>{unit}</small></span>
      </div>
      <input
        type="range"
        aria-label={`${properties.label || component.name || 'Setpoint'} tuning value`}
        min={min}
        max={max}
        step={step}
        value={draft}
        style={{ '--tuning-progress': `${progressPercent}%` }}
        disabled={commandUi.disabled}
        onInput={updateDraft}
        onPointerDown={beginEditing}
        onPointerUp={finishEditing}
        onPointerCancel={finishEditing}
        onKeyDown={beginEditing}
        onKeyUp={finishEditing}
        onBlur={() => setEditing(false)}
      />
      <div className="sb-tuning-footer">
        <span>{formatTuningValue(min, decimals)}</span>
        <span className="sb-tuning-live">LIVE {liveValue === null ? '--' : formatTuningValue(liveValue, decimals)}{unit}</span>
        <span>{formatTuningValue(max, decimals)}</span>
        <button type="button" disabled={commandUi.disabled || !dirty} onPointerDown={event => event.stopPropagation()} onClick={apply}>{tuningUi.status}</button>
      </div>
    </div>
  )
}

export function snapValue(value, gridSize) {
  const size = Number(gridSize)
  return Number.isFinite(size) && size > 0 ? Math.round(value / size) * size : value
}

function canExecuteCommand(actorRole, requiredRole = 'OPERATOR') {
  if (requiredRole === 'VIEWER') return Boolean(actorRole)
  if (requiredRole === 'EDITOR') return ['OWNER', 'ADMIN', 'EDITOR'].includes(actorRole)
  return ['OWNER', 'ADMIN', 'OPERATOR'].includes(actorRole)
}

function finiteNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function normalizeTuningValue(value, min, max, step) {
  const number = finiteNumber(value, min)
  const clamped = Math.min(max, Math.max(min, number))
  const aligned = min + Math.round((clamped - min) / step) * step
  return Number(Math.min(max, Math.max(min, aligned)).toFixed(10))
}

function formatTuningValue(value, decimals) {
  return finiteNumber(value, 0).toFixed(decimals)
}
