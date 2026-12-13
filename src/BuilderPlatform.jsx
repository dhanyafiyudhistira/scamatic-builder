import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { apiRequest, logout } from './platform/api'
import { RuntimeCanvas } from './platform/RuntimeCanvas'
import { ThemeToneSelect } from './platform/ThemeTone.jsx'
import { BoardToneToggle, useBoardTone } from './platform/BoardTone'
import { useEditorHistory } from './platform/useEditorHistory'
import { ComponentInspector, ComponentLibrary, LayersPanel, MockControls, TagManager } from './platform/BuilderPanels'
import { Panel } from './platform/BuilderPanel.jsx'
import { COMPONENT_REGISTRY, compatibleTags, componentAvailableForProject, componentDefinitionsForProject, createComponentInstance } from '../shared/component-registry.js'
import { isMarkupLayer, MARKUP_TOOLS, MARKUP_TYPE, markupBox } from '../shared/markup-stroke.js'
import { executeMockCommand, initialMockValue } from '../shared/runtime-evaluator.js'
import { hasBlockingIssues, validateProjectSchema } from '../shared/project-schema.js'
import { applyNodeRedImportPlan } from '../shared/node-red-import.js'
import { createNodeRedExport, serializeNodeRedExport } from '../shared/node-red-export.js'
import { arrangeSelection, moveSelection } from '../shared/placement.js'
import { describeVersion, nextVersionNumber } from '../shared/version-history.js'
import { auditActionCategory, auditActionLabel } from '../shared/audit-display.js'
import { ConnectorManager, FlowImportModal } from './platform/ConnectorManager.jsx'
import { WinccFlowDialog } from './platform/WinccFlowDialog.jsx'
import { planWinccFlowImport, repairWinccImportedGaugeZones, winccFlowImportMessage } from '../shared/wincc-flow.js'
import { ChartStorageManager } from './platform/ChartStorageManager.jsx'
import { CONTROL_POPUP_CHILD_TYPES, CONTROL_POPUP_MAX_CHILDREN, assignControlToPopup, copySafeComponent, detachControlFromPopup, removeComponentsAndCleanPopups, reorderPopupControl } from '../shared/control-popup.js'
import { RUNTIME_PROFILES, runtimeProfileMetadata } from '../shared/runtime-profile.js'
import { RuntimeProfileBanner, RuntimeProfileSelector } from './platform/RuntimeProfile.jsx'
import { RuntimeEngineSelector } from './platform/RuntimeEngine.jsx'
import { RUNTIME_ENGINES, runtimeEngine, runtimeEngineMetadata } from '../shared/runtime-engine.js'
import { RUNTIME_WORKER_MODES, runtimeWorkerMode, runtimeWorkerModeMetadata } from '../shared/runtime-worker-mode.js'
import { validationNoticeDetails } from '../shared/validation-notice.js'
import { encodeHardPassword } from '../shared/hard-password.js'
import { runtimeHrefWithMetrics } from '../shared/runtime-metrics-option.js'
import { validationSummary } from '../shared/validation-diagnostics.js'
import { ValidationConsole } from './platform/ValidationConsole.jsx'
import { AuthScreen } from './platform/AuthScreen.jsx'
import { RuntimeDeploymentDialog } from './platform/RuntimeDeploymentDialog.jsx'
import { PublishReview } from './platform/PublishReview.jsx'
import { isDesktopApp, openApplicationRoute, resolveDesignAsset } from './platform/desktop.js'
import { InfoPopover, InfoPopoverIntro, InfoPopoverSection } from './platform/InfoPopover.jsx'
import { DEFAULT_OUTPUT_TARGET, IOT_DASHBOARD_PROJECT_TYPE, PROJECT_TYPES, SCADA_PROJECT_TYPE, WINCC_POPUP_CHILD_TYPES, WINCC_TEMPLATE_COMPONENT_TYPES, WINCC_OUTPUT_TARGET, isIotDashboardProject, projectOutputTarget, projectRequiresSchematicAsset, projectTypeMetadata, projectTypeOf, winccTemplateSchema } from '../shared/project-type.js'
import { DASHBOARD_BREAKPOINTS, dashboardBreakpointMetadata, responsivePositionPatch, resolveResponsiveDashboard } from '../shared/responsive-dashboard.js'
import { MarkupIcon, symbolPlacement } from './platform/MarkupLayer.jsx'
import { MarkupWorkspace } from './platform/MarkupWorkspace.jsx'

const makeId = prefix => `${prefix}_${globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)}`
const recoveryKey = projectId => `scamatic.recovery.${projectId}`
const builderProjectKey = 'scamatic.builder.open-project'
const sidebarLayoutKey = 'scamatic.builder.sidebar-widths'
const designElementAccept = '.png,.jpg,.jpeg,.svg,image/png,image/jpeg,image/svg+xml'
const SIDEBAR_LIMITS = Object.freeze({
  left: { min: 260, max: 650 },
  right: { min: 280, max: 700 },
})

function readBuilderProject() {
  try {
    const stored = JSON.parse(globalThis.sessionStorage?.getItem(builderProjectKey) || 'null')
    const { userId, workspaceId, projectId } = stored || {}
    if ([userId, workspaceId, projectId].every(id => typeof id === 'string' && id)) return { userId, workspaceId, projectId }
  } catch { /* Session storage may be unavailable. */ }
  return null
}

function rememberBuilderProject(selection) {
  try {
    if (selection) globalThis.sessionStorage?.setItem(builderProjectKey, JSON.stringify(selection))
    else globalThis.sessionStorage?.removeItem(builderProjectKey)
  } catch { /* Session storage may be unavailable. */ }
}

function initialSidebarWidths() {
  try {
    const stored = JSON.parse(globalThis.localStorage?.getItem(sidebarLayoutKey) || 'null')
    return {
      left: clampSidebarWidth('left', stored?.left),
      right: clampSidebarWidth('right', stored?.right),
    }
  } catch {
    return { left: SIDEBAR_LIMITS.left.min, right: SIDEBAR_LIMITS.right.min }
  }
}

function clampSidebarWidth(side, value) {
  const limits = SIDEBAR_LIMITS[side]
  const width = Number(value)
  return Math.max(limits.min, Math.min(limits.max, Number.isFinite(width) ? Math.round(width) : limits.min))
}

function persistSidebarWidths(widths) {
  try { globalThis.localStorage?.setItem(sidebarLayoutKey, JSON.stringify(widths)) } catch { /* Storage can be unavailable in private contexts. */ }
}

function placeMarkupLayer(component, position, { breakpoint, canvas }, schema) {
  const base = schema.project.canvas
  if (breakpoint === 'desktop') component.position = position
  else {
    const scaleX = base.width / canvas.width
    const scaleY = base.height / canvas.height
    component.position = markupBox(base, position.x * scaleX, position.y * scaleY, position.width * scaleX, position.height * scaleY)
    Object.assign(component, responsivePositionPatch(component, breakpoint, position))
  }
  component.zIndex = Math.min(1_000_000, schema.components.reduce((highest, layer) => Math.max(highest, layer.zIndex || 1), 0) + 1)
}

export default function BuilderPlatform() {
  const [session, setSession] = useState({ loading: true, user: null })
  const { user } = session
  const [projects, setProjects] = useState([])
  const [currentProject, setCurrentProject] = useState(null)
  const editor = useEditorHistory(null)
  const { value: draft, replace: replaceDraft } = editor
  const draftRef = useRef(draft)
  const clipboardRef = useRef([])
  const savingRef = useRef(null)
  const markupSavingRef = useRef(false)
  const sidebarWidthsRef = useRef(null)
  const sidebarResizeCleanupRef = useRef(null)
  const projectOpenRef = useRef(null)
  const [resume, setResume] = useState(readBuilderProject)
  const resumeRequestRef = useRef(resume)
  const [sidebarWidths, setSidebarWidths] = useState(initialSidebarWidths)
  const [revision, setRevision] = useState(null)
  const [svg, setSvg] = useState(null)
  const [designAssets, setDesignAssets] = useState({})
  const [selectedIds, setSelectedIds] = useState([])
  const [mockValues, setMockValues] = useState({})
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [openingProject, setOpeningProject] = useState(null)
  const [markupTool, setMarkupTool] = useState(null)
  const markupActive = Boolean(markupTool)
  const [markupZoom, setMarkupZoom] = useState(1)
  const [markupShowGrid, setMarkupShowGrid] = useState(false)
  const [markupSaving, setMarkupSaving] = useState(false)
  const [markupSaveDialog, setMarkupSaveDialog] = useState(false)
  const [notice, setNotice] = useState(null)
  const [preview, setPreview] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [snapToGrid, setSnapToGrid] = useState(true)
  const [showGrid, setShowGrid] = useState(true)
  const [showRulers, setShowRulers] = useState(false)
  const [smartGuides, setSmartGuides] = useState(true)
  const [gridSize, setGridSize] = useState(20)
  const [zoom, setZoom] = useState(1)
  const [boardTone, setBoardTone] = useBoardTone()
  const [autoSave, setAutoSave] = useState(true)
  const [commandMessage, setCommandMessage] = useState('')
  const [lastSavedAt, setLastSavedAt] = useState(null)
  const [versions, setVersions] = useState([])
  const [auditEvents, setAuditEvents] = useState([])
  const [flowImportOpen, setFlowImportOpen] = useState(false)
  const [winccFlowDialog, setWinccFlowDialog] = useState(null)
  const [runtimeDeploymentOpen, setRuntimeDeploymentOpen] = useState(false)
  const [validationConsoleOpen, setValidationConsoleOpen] = useState(false)
  const [validationConsoleMinimized, setValidationConsoleMinimized] = useState(false)
  const [validationConsoleSource, setValidationConsoleSource] = useState(null)
  const [dashboardBreakpoint, setDashboardBreakpoint] = useState('desktop')

  useEffect(() => { draftRef.current = draft }, [draft])
  useEffect(() => { sidebarWidthsRef.current = sidebarWidths }, [sidebarWidths])
  useEffect(() => () => sidebarResizeCleanupRef.current?.(), [])
  useEffect(() => () => projectOpenRef.current?.abort(), [])
  useEffect(() => {
    if (!notice?.floating) return
    const timer = window.setTimeout(() => setNotice(current => current === notice ? null : current), 2400)
    return () => window.clearTimeout(timer)
  }, [notice])
  const activeProjectType = projectTypeOf(draft)
  const iotDashboard = isIotDashboardProject(draft)
  const winccProject = projectOutputTarget(currentProject) === WINCC_OUTPUT_TARGET
  const activeProjectTypeMetadata = projectTypeMetadata(draft)
  const componentTypeCount = componentDefinitionsForProject(activeProjectType).length
  const canvasSchema = useMemo(() => winccProject ? winccTemplateSchema(draft) : draft, [draft, winccProject])
  const issues = useMemo(() => draft ? validateProjectSchema(draft, { templateOnly: winccProject, requireAsset: !winccProject && projectRequiresSchematicAsset(draft) }) : [], [draft, winccProject])

  const updateSidebarWidth = useCallback((side, width, persist = false) => {
    setSidebarWidths(previous => {
      const next = { ...previous, [side]: clampSidebarWidth(side, width) }
      sidebarWidthsRef.current = next
      if (persist) persistSidebarWidths(next)
      return next
    })
  }, [])

  const startSidebarResize = useCallback((side, event) => {
    if (event.button !== 0) return
    event.preventDefault()
    sidebarResizeCleanupRef.current?.()
    const scale = event.currentTarget.currentCSSZoom || Number.parseFloat(getComputedStyle(document.body).zoom) || 1
    const startX = event.clientX
    const startWidth = sidebarWidthsRef.current?.[side] || SIDEBAR_LIMITS[side].min
    const move = moveEvent => {
      const delta = side === 'left' ? moveEvent.clientX - startX : startX - moveEvent.clientX
      updateSidebarWidth(side, startWidth + delta / scale)
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      window.removeEventListener('blur', finish)
      document.body.classList.remove('sb-is-resizing-sidebar')
      sidebarResizeCleanupRef.current = null
    }
    const finish = () => {
      persistSidebarWidths(sidebarWidthsRef.current)
      cleanup()
    }
    document.body.classList.add('sb-is-resizing-sidebar')
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    window.addEventListener('blur', finish)
    sidebarResizeCleanupRef.current = cleanup
  }, [updateSidebarWidth])

  const resizeSidebarByKeyboard = useCallback((side, event) => {
    const current = sidebarWidthsRef.current?.[side] || SIDEBAR_LIMITS[side].min
    let next
    if (event.key === 'Home') next = SIDEBAR_LIMITS[side].min
    else if (event.key === 'End') next = SIDEBAR_LIMITS[side].max
    else if (side === 'left' && event.key === 'ArrowLeft') next = current - 16
    else if (side === 'left' && event.key === 'ArrowRight') next = current + 16
    else if (side === 'right' && event.key === 'ArrowLeft') next = current + 16
    else if (side === 'right' && event.key === 'ArrowRight') next = current - 16
    else return
    event.preventDefault()
    updateSidebarWidth(side, next, true)
  }, [updateSidebarWidth])

  const loadSession = useCallback(async (signal) => {
    try {
      const data = await apiRequest('/api/auth', { signal })
      if (!signal?.aborted) setSession({ loading: false, user: data.user })
    } catch {
      if (!signal?.aborted) setSession({ loading: false, user: null })
    }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    loadSession(controller.signal)
    return () => controller.abort()
  }, [loadSession])

  const loadProjects = useCallback(async (signal) => {
    const data = await apiRequest('/api/projects', { signal })
    if (!signal?.aborted) setProjects(data.projects)
    return data.projects
  }, [])

  const canReadAudit = user?.capabilities?.includes('audit.read')
  const loadGovernance = useCallback(async (projectId, signal = projectOpenRef.current?.signal) => {
    const [versionData, auditData] = await Promise.all([
      apiRequest(`/api/versions?projectId=${encodeURIComponent(projectId)}`, { signal }),
      canReadAudit
        ? apiRequest(`/api/audit?projectId=${encodeURIComponent(projectId)}&limit=12`, { signal })
        : Promise.resolve({ events: [] }),
    ])
    if (signal?.aborted) return
    setVersions(versionData.versions || [])
    setAuditEvents(auditData.events || [])
  }, [canReadAudit])

  const openProject = useCallback(async (project, { restoring = false, startupSignal, preparedDraft, flowWidgets } = {}) => {
    if (startupSignal?.aborted) return
    projectOpenRef.current?.abort()
    const controller = new AbortController()
    projectOpenRef.current = controller
    const { signal } = controller
    const cancel = () => controller.abort()
    startupSignal?.addEventListener('abort', cancel, { once: true })
    setOpeningProject(project)
    setNotice(null)
    if (restoring) setResume(previous => previous && { ...previous, error: null, showPin: false })
    try {
      const data = preparedDraft ?? await apiRequest(`/api/draft?projectId=${encodeURIComponent(project.id)}`, { signal })
      if (signal.aborted) return
      const assets = data.designAssets || {}
      const desktop = isDesktopApp()
      const wincc = projectOutputTarget(project) === WINCC_OUTPUT_TARGET
      const normalize = schema => wincc ? repairWinccImportedGaugeZones(schema) : schema
      let schema = normalize(data.schema)
      let repaired = Boolean(wincc && (data.draftRepaired || schema !== data.schema))
      let recovered = false
      try {
        const local = JSON.parse(localStorage.getItem(recoveryKey(project.id)) || 'null')
        const localSchema = normalize(local?.schema)
        if (localSchema && local.revision === data.revision && JSON.stringify(localSchema) !== JSON.stringify(schema)) {
          recovered = window.confirm(`Unsaved local recovery from ${new Date(local.timestamp).toLocaleString()} was found. Restore it?`)
          if (recovered) {
            schema = localSchema
            repaired = localSchema !== local.schema
          }
        }
      } catch { /* Project recovery is optional when local storage is unavailable. */ }

      const imported = flowWidgets ? planWinccFlowImport(schema, flowWidgets, makeId) : null
      rememberBuilderProject({ userId: user.id, workspaceId: user.workspaceId, projectId: project.id })
      resumeRequestRef.current = null
      setResume(null)
      setCurrentProject(project)
      replaceDraft(schema)
      if (imported?.added.length) editor.commit(imported.schema)
      setRevision(data.revision)
      setSvg(data.svg)
      setDesignAssets(desktop ? Object.fromEntries(Object.entries(assets).map(([id, asset]) => [id, { ...asset, src: null, loading: true }])) : assets)
      setSelectedIds(imported?.added.slice(0, 1).map(component => component.id) || [])
      setMarkupTool(null)
      setDashboardBreakpoint('desktop')
      setValidationConsoleOpen(false)
      setValidationConsoleSource(null)
      setVersions([])
      setAuditEvents([])
      setDirty(recovered || repaired || Boolean(imported?.added.length))
      setMockValues(Object.fromEntries((schema.tags || []).map(tag => [tag.id, initialMockValue(tag)])))
      setNotice(imported
        ? { type: 'success', text: winccFlowImportMessage(imported) }
        : repaired ? { type: 'info', text: recovered
          ? 'Local recovery restored and imported Gauge zones adjusted.'
          : 'Imported Gauge zones adjusted to match their ranges.' }
          : recovered ? { type: 'info', text: 'Local recovery restored. Autosave will persist it.' } : null)
      if (desktop) {
        for (const [id, asset] of Object.entries(assets)) {
          resolveDesignAsset(asset).catch(() => ({ ...asset, src: null })).then(resolved => {
            if (!signal.aborted) setDesignAssets(previous => previous[id]?.loading ? { ...previous, [id]: resolved } : previous)
          })
        }
      }
      loadGovernance(project.id, signal).catch(() => { })
      return true
    } catch (error) {
      if (signal.aborted) return
      if (restoring) {
        const locked = error.code === 'PROJECT_LOCKED'
        setResume(previous => previous && { ...previous, error: error.message, lockedProject: locked ? project : null, showPin: locked })
      } else {
        setNotice({ type: 'error', text: error.message, details: validationNoticeDetails(error.issues) })
      }
    } finally {
      startupSignal?.removeEventListener('abort', cancel)
      if (projectOpenRef.current === controller) setOpeningProject(null)
    }
  }, [user, replaceDraft, editor.commit, loadGovernance])

  useEffect(() => {
    if (!user) return
    const controller = new AbortController()
    const { signal } = controller
    const selection = resumeRequestRef.current
    const matchesSession = selection?.userId === user.id && selection?.workspaceId === user.workspaceId
    if (selection && !matchesSession) {
      rememberBuilderProject(null)
      resumeRequestRef.current = null
      setResume(null)
    }
    loadProjects(signal).then(available => {
      if (signal.aborted || !selection || resumeRequestRef.current !== selection) return
      const project = user.capabilities?.includes('builder.read') && available.find(item => item.id === selection.projectId)
      if (!project) {
        setResume({ ...selection, error: 'This project is no longer available to open in Builder.' })
      } else if (project.security?.pinEnabled && !project.security.unlocked) {
        setResume({ ...selection, lockedProject: project, showPin: true })
      } else {
        return openProject(project, { restoring: true, startupSignal: signal })
      }
    }).catch(error => {
      if (signal.aborted) return
      if (selection && resumeRequestRef.current === selection) setResume({ ...selection, error: error.message })
      else setNotice({ type: 'error', text: error.message })
    })
    return () => controller.abort()
  }, [user, loadProjects, openProject])

  const changeDraft = useCallback((updater, { transient = false } = {}) => {
    if (transient) editor.mutate(updater)
    else editor.commit(updater)
    setDirty(true)
    setValidationConsoleSource(null)
  }, [editor.commit, editor.mutate])
  const finishComponentTransform = useCallback(() => {
    editor.endTransaction()
    setDirty(true)
  }, [editor.endTransaction])

  const reviewValidation = useCallback((nextIssues = null, origin = 'Live draft validation') => {
    setValidationConsoleSource({ issues: nextIssues, origin })
    setValidationConsoleMinimized(false)
    setValidationConsoleOpen(true)
  }, [])

  const updateComponent = useCallback((componentId, patch, options) => {
    changeDraft(previous => ({
      ...previous,
      components: previous.components.map(component => component.id === componentId
        ? {
          ...component,
          ...patch,
          position: patch.position || component.position,
          properties: patch.properties || component.properties,
          binding: patch.binding || component.binding,
        }
        : component),
    }), options)
  }, [changeDraft])

  const selectComponent = useCallback((componentId, { additive = false } = {}) => {
    if (!componentId) return setSelectedIds([])
    if (markupActive && !draftRef.current?.components.some(component => component.id === componentId && isMarkupLayer(component))) return
    setSelectedIds(previous => {
      if (!additive) return [componentId]
      return previous.includes(componentId) ? previous.filter(id => id !== componentId) : [...previous, componentId]
    })
  }, [markupActive])

  const addMarkup = useCallback(({ name, properties, position }, { breakpoint, canvas }) => {
    const schema = draftRef.current
    if (!schema || !session.user?.capabilities?.includes('builder.write')) return
    const base = schema.project.canvas
    const component = createComponentInstance(MARKUP_TYPE, { id: makeId('cmp'), canvas: base, index: schema.components.length })
    component.name = `${name || MARKUP_TOOLS[properties.tool]} ${schema.components.length + 1}`
    component.properties = properties.tool === 'symbol' ? properties : { color: component.properties.color, strokeWidth: component.properties.strokeWidth, ...properties }
    placeMarkupLayer(component, position, { breakpoint, canvas }, schema)
    changeDraft(previous => ({ ...previous, components: [...previous.components, component] }))
    setSelectedIds([component.id])
  }, [changeDraft, session.user])

  const addComponent = useCallback(type => {
    if (!draftRef.current) return
    const schema = draftRef.current
    if (!componentAvailableForProject(type, projectTypeOf(schema))) return
    if (winccProject && !WINCC_TEMPLATE_COMPONENT_TYPES.includes(type)) return
    const candidates = winccProject ? [] : compatibleTags(type, schema.tags)
    const tag = ['control-button', 'tuning-slider', 'operation-shifter'].includes(type)
      ? candidates.find(item => ['write', 'read-write'].includes(item.access))
      : candidates[0]
    const component = createComponentInstance(type, { id: makeId('cmp'), canvas: schema.project.canvas, tagId: tag?.id || null, index: schema.components.length })
    changeDraft(previous => ({ ...previous, components: [...previous.components, component] }))
    setSelectedIds([component.id])
  }, [changeDraft, winccProject])

  const addGrindstoneSymbol = useCallback(symbol => {
    const canvas = draftRef.current?.project.canvas
    if (!canvas) return
    addMarkup(symbolPlacement(symbol, { x: canvas.width / 2, y: canvas.height / 2 }, canvas), { breakpoint: 'desktop', canvas })
  }, [addMarkup])

  const addDesignElement = useCallback((asset, dropPoint = null, markupBreakpoint = null) => {
    if (!draftRef.current || !asset?.id) return
    const schema = draftRef.current
    const markupLayout = markupBreakpoint ? resolveResponsiveDashboard(schema, markupBreakpoint) : null
    const canvas = markupLayout?.canvas || schema.project.canvas
    const component = createComponentInstance('design-image', { id: makeId('cmp'), canvas: schema.project.canvas, index: schema.components.length })
    const ratio = Number(asset.width) > 0 && Number(asset.height) > 0 ? asset.width / asset.height : 4 / 3
    let width = Math.min(360, canvas.width * .4)
    let height = width / ratio
    if (height > canvas.height * .4) {
      height = canvas.height * .4
      width = height * ratio
    }
    width = Math.max(48, Math.min(width, canvas.width))
    height = Math.max(48, Math.min(height, canvas.height))
    const centerX = dropPoint?.x ?? canvas.width / 2
    const centerY = dropPoint?.y ?? canvas.height / 2
    component.name = asset.name || component.name
    const position = {
      ...component.position,
      width,
      height,
      x: Math.max(0, Math.min(canvas.width - width, centerX - width / 2)),
      y: Math.max(0, Math.min(canvas.height - height, centerY - height / 2)),
    }
    component.properties = { ...component.properties, assetId: asset.id, fileName: asset.name || 'Custom element' }
    if (markupLayout) {
      component.properties.markup = true
      placeMarkupLayer(component, position, markupLayout, schema)
    } else component.position = position
    setDesignAssets(previous => ({ ...previous, [asset.id]: asset }))
    changeDraft(previous => ({ ...previous, components: [...previous.components, component] }))
    setSelectedIds([component.id])
    setNotice({ type: 'success', text: `${asset.name || 'Custom element'} added to the canvas.` })
  }, [changeDraft])

  const dropDesignElement = useCallback(async (file, point, markupBreakpoint = null) => {
    if (!currentProject) return
    const openedProject = projectOpenRef.current
    setNotice({ type: 'info', text: `Uploading ${file.name}…` })
    try {
      const asset = await uploadDesignElementFile(currentProject.id, file)
      if (openedProject?.signal.aborted) return
      addDesignElement(asset, point, markupBreakpoint)
      if (markupBreakpoint) setMarkupTool({ id: 'select' })
    } catch (error) {
      if (openedProject?.signal.aborted) return
      setNotice({ type: 'error', text: error.message })
    }
  }, [addDesignElement, currentProject])

  const insertMarkupExternal = async file => {
    if (busy || markupSavingRef.current || !session.user?.capabilities?.includes('builder.write')) return
    setBusy(true)
    try { await dropDesignElement(file, null, dashboardBreakpoint) }
    finally { setBusy(false) }
  }

  const deleteSelected = useCallback(() => {
    if (selectedIds.length === 0) return
    const selected = new Set(selectedIds)
    changeDraft(previous => ({ ...previous, components: removeComponentsAndCleanPopups(previous.components, selected) }))
    setSelectedIds([])
  }, [changeDraft, selectedIds])

  const duplicateSelected = useCallback(() => {
    const schema = draftRef.current
    if (!schema || selectedIds.length === 0) return
    const selected = new Set(selectedIds)
    const copies = schema.components.filter(component => selected.has(component.id)).map((component, index) => ({
      ...structuredClone(copySafeComponent(component)),
      id: makeId('cmp'),
      name: `${component.name} copy`,
      position: { ...component.position, x: component.position.x + 20 + index * 5, y: component.position.y + 20 + index * 5 },
      zIndex: schema.components.length + index + 1,
    }))
    changeDraft(previous => ({ ...previous, components: [...previous.components, ...copies] }))
    setSelectedIds(copies.map(component => component.id))
  }, [changeDraft, selectedIds])

  const copySelected = useCallback(() => {
    const schema = draftRef.current
    if (!schema) return
    const selected = new Set(selectedIds)
    clipboardRef.current = schema.components.filter(component => selected.has(component.id)).map(component => structuredClone(component))
  }, [selectedIds])

  const cutSelected = useCallback(() => {
    const schema = draftRef.current
    if (!schema || selectedIds.length === 0) return
    const selected = new Set(selectedIds)
    clipboardRef.current = schema.components.filter(component => selected.has(component.id)).map(component => structuredClone(component))
    changeDraft(previous => ({ ...previous, components: removeComponentsAndCleanPopups(previous.components, selected) }))
    setSelectedIds([])
  }, [changeDraft, selectedIds])

  const pasteComponents = useCallback(() => {
    const schema = draftRef.current
    const clipboard = markupActive ? clipboardRef.current.filter(isMarkupLayer) : clipboardRef.current
    if (!schema || clipboard.length === 0) return
    const copies = clipboard.map((component, index) => ({
      ...structuredClone(copySafeComponent(component)), id: makeId('cmp'), name: `${component.name} copy`,
      position: { ...component.position, x: component.position.x + 30 + index * 5, y: component.position.y + 30 + index * 5 },
      zIndex: schema.components.length + index + 1,
    }))
    changeDraft(previous => ({ ...previous, components: [...previous.components, ...copies] }))
    setSelectedIds(copies.map(component => component.id))
  }, [changeDraft, markupActive])

  const reorderComponent = useCallback((componentId, direction) => {
    const schema = draftRef.current
    const component = schema?.components.find(item => item.id === componentId)
    if (!component) return
    updateComponent(componentId, { zIndex: Math.max(1, (component.zIndex || 1) + direction) })
  }, [updateComponent])

  const addExistingPopupControl = useCallback((popupId, childId) => {
    const childTypes = winccProject ? WINCC_POPUP_CHILD_TYPES : CONTROL_POPUP_CHILD_TYPES
    changeDraft(previous => ({ ...previous, components: assignControlToPopup(previous.components, popupId, childId, childTypes) }))
  }, [changeDraft, winccProject])

  const createPopupControl = useCallback((popupId, type) => {
    const childTypes = winccProject ? WINCC_POPUP_CHILD_TYPES : CONTROL_POPUP_CHILD_TYPES
    if (!childTypes.has(type) || !draftRef.current) return
    const schema = draftRef.current
    const popup = schema.components.find(item => item.id === popupId && item.type === 'control-popup')
    if (!popup || (popup.children?.length || 0) >= CONTROL_POPUP_MAX_CHILDREN) return
    const tag = winccProject ? null : compatibleTags(type, schema.tags).find(item => ['write', 'read-write'].includes(item.access))
    const component = createComponentInstance(type, { id: makeId('cmp'), canvas: schema.project.canvas, tagId: tag?.id || null, index: schema.components.length })
    changeDraft(previous => {
      const components = [...previous.components, component]
      const assigned = assignControlToPopup(components, popupId, component.id, childTypes)
      return assigned === components ? previous : { ...previous, components: assigned }
    })
    setSelectedIds([component.id])
  }, [changeDraft, winccProject])

  const detachPopupControl = useCallback((popupId, childId) => {
    changeDraft(previous => ({ ...previous, components: detachControlFromPopup(previous.components, popupId, childId) }))
    setSelectedIds([childId])
  }, [changeDraft])

  const movePopupControl = useCallback((popupId, childId, direction) => {
    changeDraft(previous => ({ ...previous, components: reorderPopupControl(previous.components, popupId, childId, direction) }))
  }, [changeDraft])

  const undo = useCallback(() => { editor.undo(); setDirty(true) }, [editor.undo])
  const redo = useCallback(() => { editor.redo(); setDirty(true) }, [editor.redo])
  const nudgeSelected = useCallback((dx, dy) => {
    if (selectedIds.length === 0) return
    changeDraft(previous => ({
      ...previous,
      components: isIotDashboardProject(previous) && dashboardBreakpoint !== 'desktop'
        ? moveResponsiveSelection(previous, selectedIds, dx, dy, dashboardBreakpoint)
        : moveSelection(previous.components, selectedIds, dx, dy, previous.project.canvas),
    }))
  }, [changeDraft, dashboardBreakpoint, selectedIds])
  const arrangeSelected = useCallback(action => {
    if (selectedIds.length < 2) return
    changeDraft(previous => ({
      ...previous,
      components: isIotDashboardProject(previous) && dashboardBreakpoint !== 'desktop'
        ? arrangeResponsiveSelection(previous, selectedIds, action, dashboardBreakpoint)
        : arrangeSelection(previous.components, selectedIds, action),
    }))
  }, [changeDraft, dashboardBreakpoint, selectedIds])

  useEffect(() => {
    if (!dirty || !draft || !currentProject) return
    try { localStorage.setItem(recoveryKey(currentProject.id), JSON.stringify({ schema: draft, revision, timestamp: Date.now() })) } catch { /* Local recovery may be unavailable. */ }
  }, [dirty, draft, revision, currentProject])

  const saveDraft = useCallback(async ({ silent = false, waitForPending = false } = {}) => {
    const openedProject = projectOpenRef.current
    if (!currentProject) return null
    let expectedRevision = revision
    const pendingSave = savingRef.current
    if (pendingSave) {
      if (!waitForPending) return null
      const savedRevision = await pendingSave.promise
      if (pendingSave.projectId === currentProject.id) {
        if (savedRevision == null) return null
        expectedRevision = savedRevision
      }
    }
    const snapshot = draftRef.current
    if (!snapshot || openedProject?.signal.aborted) return null
    const localIssues = validateProjectSchema(snapshot, { templateOnly: winccProject })
    if (hasBlockingIssues(localIssues)) {
      if (!silent) {
        setNotice({ type: 'error', text: 'Draft validation failed. Review the Validation Console.', details: validationNoticeDetails(localIssues) })
        reviewValidation(null, 'Draft save preflight')
      }
      return null
    }
    if (!silent) { setBusy(true); setNotice({ type: 'info', text: 'Saving draft…' }) }
    const save = async () => {
      try {
        const data = await apiRequest(`/api/draft?projectId=${encodeURIComponent(currentProject.id)}`, {
          method: 'PUT',
          body: JSON.stringify({ projectId: currentProject.id, schema: snapshot, revision: expectedRevision }),
        })
        if (openedProject?.signal.aborted) return null
        setRevision(data.revision)
        setLastSavedAt(new Date())
        if (draftRef.current === snapshot) {
          setDirty(false)
          try { localStorage.removeItem(recoveryKey(currentProject.id)) } catch { /* Local recovery may be unavailable. */ }
        }
        if (!silent) setNotice({ type: 'success', text: `Draft saved · revision ${data.revision}` })
        return data.revision
      } catch (error) {
        if (openedProject?.signal.aborted) return null
        setNotice({ type: 'error', text: error.message, details: validationNoticeDetails(error.issues) })
        if (error.issues?.length && !silent) reviewValidation(error.issues, 'Draft save · server validation')
        return null
      }
    }
    const pending = save()
    savingRef.current = { promise: pending, projectId: currentProject.id }
    try {
      return await pending
    } finally {
      if (savingRef.current?.promise === pending) savingRef.current = null
      if (!silent) setBusy(false)
    }
  }, [currentProject, revision, reviewValidation, winccProject])

  useEffect(() => {
    if (!autoSave || !dirty || !draft || !currentProject || busy || markupActive || reviewOpen || winccFlowDialog) return
    const timer = window.setTimeout(() => saveDraft({ silent: true }), 1800)
    return () => window.clearTimeout(timer)
  }, [autoSave, dirty, draft, currentProject, busy, markupActive, reviewOpen, winccFlowDialog, saveDraft])

  const openMarkup = () => {
    setSelectedIds([])
    setMarkupZoom(1)
    setMarkupTool({ id: 'select' })
  }
  const backToBuilder = useCallback(() => {
    setMarkupSaveDialog(false)
    setMarkupTool(null)
  }, [])
  const saveMarkup = useCallback(async ({ back = false } = {}) => {
    if (busy || markupSavingRef.current || markupSaveDialog) return
    markupSavingRef.current = true
    setMarkupSaving(true)
    try {
      const savedRevision = await saveDraft({ waitForPending: true })
      if (savedRevision != null) {
        setNotice(null)
        if (back) backToBuilder()
        else setMarkupSaveDialog(true)
      }
    } finally {
      markupSavingRef.current = false
      setMarkupSaving(false)
    }
  }, [backToBuilder, busy, markupSaveDialog, saveDraft])

  useEffect(() => {
    if (!draft || preview || reviewOpen || winccFlowDialog) return
    const zoomCanvas = markupActive ? setMarkupZoom : setZoom
    const onKey = event => {
      const modifier = event.ctrlKey || event.metaKey
      const key = event.key.toLowerCase()
      if (markupActive && modifier && key === 's') {
        event.preventDefault()
        if (!event.repeat) void saveMarkup()
        return
      }
      if (markupActive && (markupSaveDialog || markupSavingRef.current)) return
      const target = event.target
      if (target instanceof HTMLElement && (target.matches('input, textarea, select') || target.isContentEditable)) return
      if (key === 'escape' && markupActive) setMarkupTool({ id: 'select' })
      else if (modifier && key === 'z') { event.preventDefault(); event.shiftKey ? redo() : undo() }
      else if (modifier && key === 'y') { event.preventDefault(); redo() }
      else if (modifier && key === 'x') { event.preventDefault(); cutSelected() }
      else if (modifier && key === 'c') { event.preventDefault(); copySelected() }
      else if (modifier && key === 'v') { event.preventDefault(); pasteComponents() }
      else if (modifier && key === 'd') { event.preventDefault(); duplicateSelected() }
      else if (modifier && (key === '=' || key === '+')) { event.preventDefault(); zoomCanvas(value => Math.min(2, value + .1)) }
      else if (modifier && key === '-') { event.preventDefault(); zoomCanvas(value => Math.max(.5, value - .1)) }
      else if (modifier && key === '0') { event.preventDefault(); zoomCanvas(1) }
      else if (!modifier && ['arrowleft', 'arrowright', 'arrowup', 'arrowdown'].includes(key)) {
        event.preventDefault()
        const step = event.shiftKey ? gridSize : 1
        nudgeSelected(key === 'arrowleft' ? -step : key === 'arrowright' ? step : 0, key === 'arrowup' ? -step : key === 'arrowdown' ? step : 0)
      }
      else if (key === 'delete' || key === 'backspace') { event.preventDefault(); deleteSelected() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [draft, preview, reviewOpen, winccFlowDialog, markupActive, markupSaveDialog, saveMarkup, undo, redo, cutSelected, copySelected, pasteComponents, duplicateSelected, deleteSelected, nudgeSelected, gridSize])

  const publish = async () => {
    const preflightIssues = validateProjectSchema(draftRef.current, { requireAsset: projectRequiresSchematicAsset(draftRef.current) })
    if (hasBlockingIssues(preflightIssues)) {
      setNotice({ type: 'error', text: 'Publish validation failed. Review the Validation Console.', details: validationNoticeDetails(preflightIssues) })
      reviewValidation(null, 'Publish preflight')
      return
    }
    let publishRevision = revision
    if (dirty) {
      const saved = await saveDraft()
      if (!saved) return
      publishRevision = saved
    }
    setBusy(true)
    setNotice({ type: 'info', text: 'Validating and publishing…' })
    try {
      const data = await apiRequest('/api/publish', { method: 'POST', body: JSON.stringify({ projectId: currentProject.id, expectedDraftRevision: publishRevision, idempotencyKey: globalThis.crypto.randomUUID(), message: `Published revision ${publishRevision}` }) })
      setNotice({ type: 'success', text: `Published version ${data.version} · ${data.checksum.slice(0, 10)}` })
      setCurrentProject(previous => ({ ...previous, activeVersionId: data.versionId }))
      await loadProjects()
      await loadGovernance(currentProject.id)
    } catch (error) {
      setNotice({ type: 'error', text: error.message, details: validationNoticeDetails(error.issues) })
      if (error.issues?.length) reviewValidation(error.issues, 'Publish · server validation')
    } finally { setBusy(false) }
  }

  const restoreVersion = async version => {
    const nextVersion = nextVersionNumber(versions)
    if (!window.confirm(`Create v${nextVersion} from published v${version.version} and make v${nextVersion} active?\n\nHistory remains immutable: v${version.version} stays unchanged and the draft is not modified.`)) return
    setBusy(true)
    try {
      const data = await apiRequest('/api/versions', { method: 'POST', body: JSON.stringify({ projectId: currentProject.id, versionId: version.id, idempotencyKey: globalThis.crypto.randomUUID(), message: `Restored from v${version.version}` }) })
      setCurrentProject(previous => ({ ...previous, activeVersionId: data.version.id }))
      setNotice({ type: 'success', text: `v${data.version.version} is now ACTIVE · restored from v${version.version}. v${version.version} remains in history; draft unchanged.` })
      await loadGovernance(currentProject.id)
    } catch (error) { setNotice({ type: 'error', text: error.message }) } finally { setBusy(false) }
  }

  const runMockCommand = useCallback(async (component, tag, requestedValue) => {
    const result = executeMockCommand(component, tag, mockValues[tag.id], requestedValue, { components: draftRef.current?.components || [] })
    if (result.ok) {
      setMockValues(previous => ({ ...previous, [tag.id]: result.value }))
      if (result.resetAfterMs) window.setTimeout(() => setMockValues(previous => ({ ...previous, [tag.id]: false })), result.resetAfterMs)
    }
    setCommandMessage(result.message)
    window.setTimeout(() => setCommandMessage(''), 1800)
    return result
  }, [mockValues])

  const changeRuntimeProfile = useCallback(nextProfile => {
    if (!RUNTIME_PROFILES.includes(nextProfile) || nextProfile === draftRef.current?.project?.runtimeProfile) return
    if (nextProfile === 'real' && !window.confirm('Switch this draft to REAL PLC? Published controls can actuate physical equipment through ThingsBoard and the edge gateway.')) return
    changeDraft(previous => ({
      ...previous,
      project: { ...previous.project, runtimeProfile: nextProfile },
    }))
  }, [changeDraft])

  const changeRuntimeEngine = useCallback(async nextEngine => {
    if (!currentProject || !RUNTIME_ENGINES.includes(nextEngine) || nextEngine === runtimeEngine(currentProject)) return
    setBusy(true)
    setNotice({ type: 'info', text: `Saving ${runtimeEngineMetadata(nextEngine).label} preference…` })
    try {
      const data = await apiRequest(`/api/projects?id=${encodeURIComponent(currentProject.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ projectId: currentProject.id, action: 'set-runtime-engine', runtimeEnginePreference: nextEngine }),
      })
      setCurrentProject(data.project)
      setProjects(previous => previous.map(project => project.id === data.project.id ? data.project : project))
      setNotice({
        type: 'success',
        text: nextEngine === 'isaac'
          ? 'Isaac preference saved. Standard remains active unless the service explicitly enables the experimental canary.'
          : 'Standard runtime selected for new sessions.',
      })
    } catch (error) {
      setNotice({ type: 'error', text: error.message })
    } finally {
      setBusy(false)
    }
  }, [currentProject])

  const handleLogout = async () => {
    closeProject()
    await logout().catch(() => { })
    setSession({ loading: false, user: null })
  }
  const closeProject = () => {
    projectOpenRef.current?.abort()
    rememberBuilderProject(null)
    resumeRequestRef.current = null
    setResume(null)
    setOpeningProject(null)
    setMarkupTool(null)
    setPreview(false)
    setReviewOpen(false)
    setCurrentProject(null)
    replaceDraft(null)
    setSelectedIds([])
    setDesignAssets({})
    setFlowImportOpen(false)
    setWinccFlowDialog(null)
    setRuntimeDeploymentOpen(false)
    setValidationConsoleOpen(false)
    setValidationConsoleSource(null)
    setDashboardBreakpoint('desktop')
  }

  const resetDashboardBreakpoint = useCallback(() => {
    if (!['tablet', 'mobile'].includes(dashboardBreakpoint)) return
    changeDraft(previous => ({
      ...previous,
      components: previous.components.map(component => {
        if (markupActive && !isMarkupLayer(component)) return component
        if (!component.responsivePositions?.[dashboardBreakpoint]) return component
        const responsivePositions = { ...component.responsivePositions }
        delete responsivePositions[dashboardBreakpoint]
        const next = { ...component }
        if (Object.keys(responsivePositions).length) next.responsivePositions = responsivePositions
        else delete next.responsivePositions
        return next
      }),
    }))
  }, [changeDraft, dashboardBreakpoint, markupActive])
  const handleWorkspaceSwitch = async workspaceId => {
    if (!workspaceId || workspaceId === session.user?.workspaceId) return
    setBusy(true)
    setNotice(null)
    try {
      const data = await apiRequest('/api/auth', { method: 'PUT', body: JSON.stringify({ workspaceId }) })
      setProjects([])
      closeProject()
      setSession({ loading: false, user: data.user })
      const workspace = data.user.workspaces?.find(item => item.current)
      setNotice({ type: 'success', text: `${workspace?.name || 'Selected workspace'} active`, floating: true })
    } catch (error) {
      setNotice({ type: 'error', text: error.message })
      throw error
    } finally {
      setBusy(false)
    }
  }

  const exportNodeRedFlow = () => {
    try {
      const result = createNodeRedExport(draftRef.current)
      const url = URL.createObjectURL(new Blob([serializeNodeRedExport(result)], { type: 'application/json;charset=utf-8' }))
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = result.fileName
      anchor.style.display = 'none'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      setTimeout(() => URL.revokeObjectURL(url), 0)
      setNotice({ type: 'success', text: `Node-RED flow exported: ${result.stats.tags} tags, ${result.stats.dashboardNodes} dashboard nodes, no credentials, and ${result.warnings.length} embedded setup note${result.warnings.length === 1 ? '' : 's'}.` })
    } catch (exportError) {
      setNotice({ type: 'error', text: exportError.message })
    }
  }

  const sendFlowToWincc = () => {
    try {
      const flow = serializeNodeRedExport(createNodeRedExport(draftRef.current))
      setWinccFlowDialog({ flow })
      loadProjects(projectOpenRef.current?.signal).catch(() => { })
    } catch (error) {
      setNotice({ type: 'error', text: error.message })
    }
  }

  const createWinccFlowProject = async name => {
    const slug = slugify(name) || makeId('wincc').replace('_', '-')
    const { width, height } = draftRef.current.project.canvas
    const data = await apiRequest('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ name, slug, width, height, projectType: SCADA_PROJECT_TYPE, outputTarget: WINCC_OUTPUT_TARGET }),
    })
    setProjects(previous => [...previous.filter(project => project.id !== data.project.id), data.project])
    return data.project
  }

  const unlockWinccFlowProject = async (id, pin) => {
    await apiRequest(`/api/projects?id=${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ projectId: id, action: 'unlock', pin }),
    })
    setProjects(previous => previous.map(project => project.id === id
      ? { ...project, security: { ...project.security, unlocked: true } }
      : project))
  }

  const applyWinccFlow = async (widgets, destination) => {
    if (!destination) {
      const plan = planWinccFlowImport(draftRef.current, widgets, makeId)
      if (plan.added.length) {
        changeDraft(() => plan.schema)
        setSelectedIds([plan.added[0].id])
      }
      setNotice({ type: 'success', text: winccFlowImportMessage(plan) })
    } else {
      if (projectOutputTarget(destination) !== WINCC_OUTPUT_TARGET) throw new Error('Choose a WinCC project.')
      const signal = projectOpenRef.current?.signal
      const data = await apiRequest(`/api/draft?projectId=${encodeURIComponent(destination.id)}`, { signal })
      if (signal?.aborted) return
      if (dirty) {
        const pendingSave = savingRef.current
        const savedRevision = pendingSave?.projectId === currentProject.id ? await pendingSave.promise : null
        if (signal?.aborted) return
        try {
          localStorage.setItem(recoveryKey(currentProject.id), JSON.stringify({
            schema: draftRef.current, revision: savedRevision ?? revision, timestamp: Date.now(),
          }))
        } catch {
          if (await saveDraft({ silent: true, waitForPending: true }) == null) {
            throw new Error('Save your SCADA draft before opening the WinCC destination.')
          }
        }
      }
      if (!(await openProject(destination, { preparedDraft: data, flowWidgets: widgets }))) {
        throw new Error('Unable to open the WinCC draft. Try opening the destination again.')
      }
    }
    setWinccFlowDialog(null)
  }

  const exportHostedRuntime = async target => {
    const result = await apiRequest('/api/runtime-export', {
      method: 'POST',
      signal: projectOpenRef.current?.signal,
      body: JSON.stringify({ projectId: currentProject.id, target }),
    })
    downloadExportArchive(result)
    return result
  }

  const exportWincc = async () => {
    const signal = projectOpenRef.current?.signal
    setBusy(true)
    setNotice({ type: 'info', text: 'Preparing WinCC Unified V21 package…' })
    try {
      const savedRevision = dirty || savingRef.current ? await saveDraft({ silent: true, waitForPending: true }) : revision
      if (signal?.aborted) return
      if (savedRevision == null) throw new Error('Save a valid draft before exporting to WinCC.')
      const result = await apiRequest('/api/runtime-export', {
        method: 'POST',
        body: JSON.stringify({ projectId: currentProject.id, target: WINCC_OUTPUT_TARGET, revision: savedRevision }),
        signal,
      })
      if (signal?.aborted) return
      downloadExportArchive(result)
      const details = result.warnings.length ? ' Review the export notes in manifest.json.' : ''
      setNotice({ type: 'success', text: `WinCC template exported · ${result.componentCount} items. Open README.md to generate the TIA Portal project.${details}` })
    } catch (error) {
      if (!signal?.aborted) setNotice({ type: 'error', text: error.message, details: validationNoticeDetails(error.issues || []) })
    } finally { setBusy(false) }
  }

  if (session.loading) return <CenteredState title="Loading session…" />
  if (!session.user) return <AuthScreen onAuthenticated={loadSession} />
  if (resume) {
    const { lockedProject, showPin, error } = resume
    const openUnlocked = () => openProject({ ...lockedProject, security: { ...lockedProject.security, unlocked: true } }, { restoring: true })
    return (
      <div className="sb-centered-state sb-builder-resume">
        <BuilderBackButton onClick={closeProject} />
        {openingProject || (!lockedProject && !error) ? <><span className="sb-spinner" /><p>Reopening project…</p></> : (
          <>
            <p role={error ? 'alert' : undefined}>{lockedProject ? 'Unlock the project to continue in Builder.' : error}</p>
            {lockedProject && <button type="button" onClick={() => setResume(previous => ({ ...previous, showPin: true }))}>Unlock project</button>}
          </>
        )}
        {lockedProject && showPin && (
          <ProjectPinModal
            project={lockedProject}
            mode="unlock"
            canRecover={user.capabilities?.includes('project.manage')}
            onClose={() => setResume(previous => ({ ...previous, showPin: false }))}
            onUnlocked={openUnlocked}
            onRecovered={openUnlocked}
          />
        )}
      </div>
    )
  }
  if (!currentProject || !draft) return <ProjectHome user={session.user} projects={projects} busy={busy || Boolean(openingProject)} openingProject={openingProject} onOpen={openProject} onCreated={project => { setProjects(previous => [project, ...previous.filter(item => item.id !== project.id)]); return openProject(project) }} onProjectsChanged={loadProjects} onProjectUpdated={updatedProject => setProjects(previous => previous.map(project => project.id === updatedProject.id ? updatedProject : project))} onNotice={setNotice} onSwitchWorkspace={handleWorkspaceSwitch} onLogout={handleLogout} notice={notice} />

  if (reviewOpen && !winccProject) {
    return <PublishReview key={currentProject.id} project={currentProject} draft={draft}
      revision={revision} dirty={dirty} svg={svg} designAssets={designAssets} initialBreakpoint={dashboardBreakpoint}
      boardTone={boardTone} onBoardToneChange={setBoardTone} onClose={() => {
        setReviewOpen(false)
        window.requestAnimationFrame(() => document.querySelector('.sb-file-menu .sb-view-menu-trigger')?.focus())
      }} />
  }

  if (preview) {
    const previewProfile = runtimeProfileMetadata(draft)
    return <div className={`sb-preview-page mode-${activeProjectType}`}><div className="sb-runtime-toolbar"><div><strong>{activeProjectTypeMetadata.builderLabel} Preview</strong><span>{winccProject ? 'WinCC template' : previewProfile.label} · revision {revision}</span></div><div className="sb-runtime-toolbar-actions"><BoardToneToggle value={boardTone} onChange={setBoardTone} /><button type="button" onClick={() => setPreview(false)}>Back to builder</button></div></div>{!winccProject && <RuntimeProfileBanner profile={previewProfile} preview />}<RuntimeCanvas schema={canvasSchema} templateOnly={winccProject} svg={svg} designAssets={designAssets} values={mockValues} boardTone={boardTone} actorRole={session.user.role} onCommand={!winccProject && previewProfile.commandEnabled ? runMockCommand : undefined} commandConnectionAvailable={!winccProject && previewProfile.commandEnabled} />{!winccProject && <MockControls tags={draft.tags} values={mockValues} onChange={setMockValues} message={commandMessage} />}</div>
  }

  const selected = selectedIds.length === 1 ? draft.components.find(component => component.id === selectedIds[0]) : null
  const currentDashboardLayout = iotDashboard ? resolveResponsiveDashboard(draft, dashboardBreakpoint) : null
  const inspectedSelected = selected && currentDashboardLayout && dashboardBreakpoint !== 'desktop'
    ? { ...selected, position: currentDashboardLayout.positions.get(selected.id) || selected.position }
    : selected
  const updateInspectedSelected = patch => {
    if (!selected) return
    if (iotDashboard && dashboardBreakpoint !== 'desktop' && patch.position) {
      const { position, ...rest } = patch
      updateComponent(selected.id, { ...rest, ...responsivePositionPatch(selected, dashboardBreakpoint, position) })
      return
    }
    updateComponent(selected.id, patch)
  }
  const profile = runtimeProfileMetadata(draft)
  const engine = runtimeEngineMetadata(currentProject)
  const markupLayers = markupActive ? draft.components.filter(isMarkupLayer) : []
  const selectionProperties = inspectedSelected
    ? <ComponentInspector component={inspectedSelected} components={draft.components} tags={canvasSchema.tags} directThingsBoard={iotDashboard} templateOnly={winccProject} onChange={updateInspectedSelected} onDelete={deleteSelected} onDuplicate={duplicateSelected} onAddPopupChild={addExistingPopupControl} onCreatePopupChild={createPopupControl} onDetachPopupChild={detachPopupControl} onReorderPopupChild={movePopupControl} onSelectChild={childId => selectComponent(childId)} />
    : selectedIds.length > 1
      ? <MultiSelectionActions count={selectedIds.length} onArrange={arrangeSelected} onDuplicate={duplicateSelected} onDelete={deleteSelected} onLock={() => batchPatch(selectedIds, { locked: true }, changeDraft)} onHide={() => batchPatch(selectedIds, { visible: false }, changeDraft)} />
      : <p className="sb-muted">{markupActive ? 'Select a markup layer to edit its properties.' : 'Select a component on the canvas or Layers panel.'}</p>

  return (
    <div className={`sb-app ${markupActive ? 'is-markup-workspace' : `mode-${activeProjectType}`}`}>
      <header className="sb-topbar">
        <nav className="sb-header-menus" aria-label="Builder navigation and menus">
          {!markupActive && <BuilderBackButton onClick={closeProject} />}
          <FileMenu
            key={markupActive ? 'markup-file' : 'builder-file'}
            markupWorkspace={markupActive}
            autoSave={autoSave}
            onAutoSaveChange={setAutoSave}
            dirty={dirty}
            revision={revision}
            lastSavedAt={lastSavedAt}
            busy={busy || markupSaving}
            onSave={markupActive ? saveMarkup : () => saveDraft()}
            onSaveBack={markupActive ? () => saveMarkup({ back: true }) : undefined}
            onPreview={() => setPreview(true)}
            onReview={winccProject ? undefined : () => setReviewOpen(true)}
            canImportFlow={session.user.capabilities?.includes('source.configure')}
            onImportFlow={() => setFlowImportOpen(true)}
            exportFlowDisabled={!draft.tags.length && !draft.components.length}
            onExportFlow={exportNodeRedFlow}
            onImportWinccFlow={winccProject && session.user.capabilities?.includes('builder.write') ? () => setWinccFlowDialog({}) : undefined}
            onSendWinccFlow={!winccProject && !iotDashboard && session.user.capabilities?.includes('builder.write') ? sendFlowToWincc : undefined}
            canPublish={!winccProject && session.user.capabilities?.includes('project.publish')}
            onPublish={publish}
            runtimeHref={!winccProject && currentProject.activeVersionId ? `/runtime/${currentProject.slug}` : null}
            nodeRedFlowEnabled={!iotDashboard && !winccProject}
            canExportRuntime={!winccProject && session.user.capabilities?.includes('project.manage')}
            exportRuntimeDisabled={!currentProject.activeVersionId}
            onOpenRuntimeDeployment={() => setRuntimeDeploymentOpen(true)}
            onExportWincc={winccProject && session.user.capabilities?.includes('project.manage') ? exportWincc : undefined}
          />
          <EditMenu
            canUndo={editor.canUndo && !markupSaving}
            canRedo={editor.canRedo && !markupSaving}
            canCut={selectedIds.length > 0 && !markupSaving}
            canDuplicate={selectedIds.length > 0 && !markupSaving}
            onUndo={undo}
            onRedo={redo}
            onCut={cutSelected}
            onDuplicate={duplicateSelected}
            canMarkup={!busy && session.user.capabilities?.includes('builder.write')}
            onOpenMarkup={!markupActive ? openMarkup : null}
          />
          {markupActive && <InsertMenu disabled={busy || markupSaving} onInsert={insertMarkupExternal} />}
          <ViewMenu
            key={markupActive ? 'markup-view' : 'builder-view'}
            canvas={markupActive && currentDashboardLayout ? currentDashboardLayout.canvas : draft.project.canvas}
            boardTone={boardTone}
            onBoardToneChange={setBoardTone}
            gridSize={gridSize}
            onGridSizeChange={setGridSize}
            showGrid={markupActive ? markupShowGrid : showGrid}
            onShowGridChange={markupActive ? setMarkupShowGrid : setShowGrid}
            snapToGrid={snapToGrid}
            onSnapToGridChange={setSnapToGrid}
            smartGuides={smartGuides}
            onSmartGuidesChange={setSmartGuides}
            showRulers={showRulers}
            onShowRulersChange={setShowRulers}
            zoom={markupActive ? markupZoom : zoom}
            onZoomChange={markupActive ? setMarkupZoom : setZoom}
            preference={markupActive && iotDashboard ? { schema: draft, value: dashboardBreakpoint, onChange: setDashboardBreakpoint, onReset: resetDashboardBreakpoint, layers: markupLayers, disabled: busy || markupSaving } : null}
          />
        </nav>
        {markupActive
          ? <h1 className="sb-markup-document-title"><MarkupIcon /><span>Markup</span><span className="sb-markup-document-name">{currentProject.name}</span></h1>
          : <div className="sb-project-title"><strong>{currentProject.name}</strong><span>/{currentProject.slug}</span><i className="sb-project-mode-chip">{winccProject ? 'WinCC Unified' : activeProjectTypeMetadata.label}</i></div>}
      </header>
      {notice && <div className={`sb-builder-notice ${notice.type} ${notice.details?.length ? 'has-details' : ''}`} role="status" aria-live={notice.type === 'error' ? 'assertive' : 'polite'}>
        <span>{notice.text}</span>
        {notice.details?.length > 0 && <ul>{notice.details.map((detail, index) => <li className={detail.severity} key={`${detail.path}-${detail.message}-${index}`}><b>{detail.severity === 'warning' ? 'Warning' : 'Error'}</b><span>{detail.message}</span>{detail.path && <code>{detail.path}</code>}</li>)}</ul>}
      </div>}

      {markupActive ? <MarkupWorkspace
        tool={markupTool}
        onTool={setMarkupTool}
        onBack={backToBuilder}
        onContinue={() => setMarkupSaveDialog(false)}
        zoom={markupZoom}
        dirty={dirty}
        saving={markupSaving}
        saveDialog={markupSaveDialog}
        dimensions={currentDashboardLayout?.canvas || draft.project.canvas}
        canvas={<RuntimeCanvas schema={canvasSchema} templateOnly={winccProject} svg={svg} designAssets={designAssets} values={mockValues} selectedIds={selectedIds} editable markupWorkspace boardTone={boardTone} zoom={markupZoom} gridSize={gridSize} snapToGrid={snapToGrid} showGrid={markupShowGrid} showRulers={showRulers} smartGuides={smartGuides} responsiveBreakpoint={dashboardBreakpoint} onSelect={selectComponent} onChange={updateComponent} onTransformStart={editor.beginTransaction} onTransformEnd={finishComponentTransform} markupTool={markupTool.id !== 'select' ? markupTool : null} onMarkupCommit={addMarkup} />}
        properties={selectionProperties}
        layers={<LayersPanel components={markupLayers} selectedIds={selectedIds} onSelect={selectComponent} onPatch={updateComponent} onReorder={reorderComponent} />}
        layerCount={markupLayers.length}
      /> : <div
        className="sb-builder-grid"
        style={{
          '--sb-left-sidebar-width': `${sidebarWidths.left}px`,
          '--sb-right-sidebar-width': `${sidebarWidths.right}px`,
        }}
      >
        <aside className="sb-sidebar left">
          <Panel title="Components" description={winccProject ? 'WinCC widgets and industrial symbols' : `${componentTypeCount} component types · Controls and indicators`} collapsible expandable defaultOpen={false} storageKey={`scamatic.panel.components.${currentProject.id}`}>
            <ComponentLibrary projectType={activeProjectType} componentTypes={winccProject ? WINCC_TEMPLATE_COMPONENT_TYPES : undefined} onAdd={addComponent} onAddSymbol={winccProject ? addGrindstoneSymbol : undefined} />
          </Panel>
          <Panel title={iotDashboard ? 'Dashboard Assets' : 'Schematic Assets'} description={`${Object.keys(designAssets).length} custom images · PNG, JPG, or SVG`}>
            <div className="sb-schematic-assets">
              {!iotDashboard && <><span className="sb-asset-section-label">Base schematic</span>
                <SvgUploader projectId={currentProject.id} beforeUpload={() => dirty ? saveDraft() : revision} onUploaded={({ svg: nextSvg, assetId, revision: nextRevision }) => { setSvg(nextSvg); setRevision(nextRevision); editor.mutate(previous => ({ ...previous, project: { ...previous.project, svgAssetId: assetId } })); setDirty(false); setNotice({ type: 'success', text: 'SVG sanitized and stored.' }) }} onError={text => setNotice({ type: 'error', text })} /></>}
              <span className="sb-asset-section-label">Design elements</span>
              <DesignElementUploader projectId={currentProject.id} onUploaded={addDesignElement} onError={text => setNotice({ type: 'error', text })} />
              <small>{iotDashboard ? 'Optional dashboard media can be uploaded or dropped directly onto the board. No base schematic is required.' : 'Upload here or drop a file directly onto the board. Each image becomes a movable, resizable layer.'}</small>
            </div>
          </Panel>
          {!winccProject && <>
          <Panel title="Data sources" description={`${draft.dataSources.length} sources · Connectors and configuration`} collapsible defaultOpen={false} storageKey={`scamatic.panel.sources.${currentProject.id}`}><ConnectorManager projectId={currentProject.id} schema={draft} onSchemaChange={changeDraft} canConfigure={session.user.capabilities?.includes('source.configure')} canRotateSecret={session.user.capabilities?.includes('secret.rotate')} draftDirty={dirty} directThingsBoard={iotDashboard} onNotice={setNotice} /></Panel>
          {session.user.capabilities?.includes('chart-storage.manage') && <ChartStorageManager workspaceId={session.user.workspaceId} onNotice={setNotice} />}
          <Panel title="Tags & simulation" description={`${draft.tags.length} tags · ${profile.label} · Bindings and simulation`} collapsible defaultOpen={false} storageKey={`scamatic.panel.tags.${currentProject.id}`}>
            <div className="sb-tags-simulation-layout">
              <RuntimeProfileSelector value={profile.id} onChange={changeRuntimeProfile} />
              <TagManager schema={draft} values={mockValues} onSchemaChange={changeDraft} onValuesChange={setMockValues} />
            </div>
          </Panel>
          </>}
          <Panel title="Layers" description={`${draft.components.length} layers · Visibility, locking, and stacking order`} collapsible defaultOpen={false} storageKey={`scamatic.panel.layers.${currentProject.id}`}><LayersPanel components={draft.components} selectedIds={selectedIds} onSelect={selectComponent} onPatch={updateComponent} onReorder={reorderComponent} /></Panel>
          <Panel title={`Validation · ${issues.length}`}><ValidationPanel issues={issues} onReview={() => reviewValidation(null, 'Live draft validation')} /></Panel>
        </aside>
        <div
          className="sb-sidebar-resizer left"
          role="separator"
          aria-label="Resize left sidebar"
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_LIMITS.left.min}
          aria-valuemax={SIDEBAR_LIMITS.left.max}
          aria-valuenow={sidebarWidths.left}
          tabIndex={0}
          onPointerDown={event => startSidebarResize('left', event)}
          onKeyDown={event => resizeSidebarByKeyboard('left', event)}
        />

        <main className="sb-workspace">
          {iotDashboard && <DashboardBreakpointToolbar value={dashboardBreakpoint} schema={draft} onChange={setDashboardBreakpoint} onReset={resetDashboardBreakpoint} />}
          <RuntimeCanvas schema={canvasSchema} templateOnly={winccProject} svg={svg} designAssets={designAssets} values={mockValues} selectedIds={selectedIds} editable boardTone={boardTone} zoom={zoom} gridSize={gridSize} snapToGrid={snapToGrid} showGrid={showGrid} showRulers={showRulers} smartGuides={smartGuides} responsiveBreakpoint={iotDashboard ? dashboardBreakpoint : 'auto'} onSelect={selectComponent} onChange={updateComponent} onTransformStart={editor.beginTransaction} onTransformEnd={finishComponentTransform} onDesignFileDrop={!iotDashboard || dashboardBreakpoint === 'desktop' ? dropDesignElement : undefined} />
        </main>

        <aside className="sb-sidebar right">
          <Panel title={selectedIds.length > 1 ? `${selectedIds.length} components selected` : 'Properties'}>
            {selectionProperties}
          </Panel>
          <Panel title="Project schema"><dl className="sb-metadata"><div><dt>Version</dt><dd>{draft.schemaVersion}</dd></div><div><dt>Builder</dt><dd>{activeProjectTypeMetadata.label}</dd></div>{winccProject ? <div><dt>Target</dt><dd>WinCC Unified V21</dd></div> : <><div><dt>Profile</dt><dd>{profile.label}</dd></div><div><dt>Engine</dt><dd>{engine.label}</dd></div></>}<div><dt>Components</dt><dd>{draft.components.length}</dd></div>{!winccProject && <div><dt>Tags</dt><dd>{draft.tags.length}</dd></div>}<div><dt>Asset</dt><dd>{draft.project.svgAssetId ? 'Sanitized' : iotDashboard || winccProject ? 'Optional' : 'Missing'}</dd></div><div><dt>History</dt><dd>{editor.canUndo ? 'Available' : 'Clean'}</dd></div></dl></Panel>
          {!winccProject && <><Panel title="Runtime engine" description={`${engine.label} · Operational preference`} collapsible defaultOpen={false} storageKey={`scamatic.panel.runtime-engine.${currentProject.id}`}>
            <RuntimeEngineSelector value={engine.id} onChange={changeRuntimeEngine} disabled={busy || !session.user.capabilities?.includes('project.manage')} />
          </Panel>
          <Panel title="Published history" titleInfo={<><InfoPopoverIntro>Published snapshots are immutable and remain available as a durable project history.</InfoPopoverIntro><InfoPopoverSection title="RESTORE">Restoring creates the next numbered snapshot and preserves the selected source version unchanged.</InfoPopoverSection><InfoPopoverSection title="ACTIVE VERSION">The active snapshot is the version used by published operational runtimes.</InfoPopoverSection></>} description={`${versions.length} snapshots · Publish and restore history`} collapsible defaultOpen={false} storageKey={`scamatic.panel.versions.${currentProject.id}`}><VersionList versions={versions} activeVersionId={currentProject.activeVersionId} canRestore={session.user.capabilities?.includes('project.publish')} busy={busy} onRestore={restoreVersion} /></Panel></>}
          {session.user.capabilities?.includes('audit.read') && <Panel title="Recent audit" description={`${auditEvents.length} events · Security and command activity`} collapsible defaultOpen={false} storageKey={`scamatic.panel.audit.${currentProject.id}`}><AuditList events={auditEvents} /></Panel>}
          <Panel title="Shortcuts"><div className="sb-shortcuts"><span><kbd>Arrow</kbd> Nudge 1 px</span><span><kbd>Shift + Arrow</kbd> Nudge by grid</span><span><kbd>Shift + click</kbd> Multi-select</span><span><kbd>Ctrl Z/Y</kbd> Undo/redo</span><span><kbd>Ctrl X</kbd> Cut selection</span><span><kbd>Ctrl C/V</kbd> Copy/paste</span><span><kbd>Ctrl D</kbd> Duplicate</span><span><kbd>Delete</kbd> Remove</span></div></Panel>
        </aside>
        <div
          className="sb-sidebar-resizer right"
          role="separator"
          aria-label="Resize right sidebar"
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_LIMITS.right.min}
          aria-valuemax={SIDEBAR_LIMITS.right.max}
          aria-valuenow={sidebarWidths.right}
          tabIndex={0}
          onPointerDown={event => startSidebarResize('right', event)}
          onKeyDown={event => resizeSidebarByKeyboard('right', event)}
        />
      </div>}
      {!iotDashboard && flowImportOpen && <FlowImportModal schema={draft} onClose={() => setFlowImportOpen(false)} onApply={plan => {
        changeDraft(previous => applyNodeRedImportPlan(previous, plan))
        setMockValues(previous => ({ ...previous, ...Object.fromEntries(plan.tags.map(tag => [tag.id, initialMockValue(tag)])) }))
        setFlowImportOpen(false)
        setNotice({ type: 'success', text: `Flow imported: ${plan.stats.tagsCreated} new tags and ${plan.stats.componentsCreated} new components. Reused items were not duplicated.` })
      }} />}
      {winccFlowDialog && <WinccFlowDialog
        flow={winccFlowDialog.flow}
        projects={projects.filter(project => projectOutputTarget(project) === WINCC_OUTPUT_TARGET)}
        onCreate={session.user.capabilities?.includes('project.create') ? createWinccFlowProject : undefined}
        onApply={applyWinccFlow}
        onUnlock={unlockWinccFlowProject}
        onClose={() => setWinccFlowDialog(null)}
      />}
      {runtimeDeploymentOpen && <RuntimeDeploymentDialog projectName={currentProject.name} onExport={exportHostedRuntime} onClose={() => setRuntimeDeploymentOpen(false)} />}
      <ValidationConsole
        open={validationConsoleOpen}
        minimized={validationConsoleMinimized}
        schema={draft}
        issues={validationConsoleSource?.issues ?? issues}
        origin={validationConsoleSource?.origin || 'Live draft validation'}
        onMinimize={() => setValidationConsoleMinimized(value => !value)}
        onClose={() => { setValidationConsoleOpen(false); setValidationConsoleSource(null) }}
        onLocate={diagnostic => {
          if (!diagnostic.sourceId) return
          selectComponent(diagnostic.sourceId)
          setValidationConsoleMinimized(true)
        }}
      />
    </div>
  )
}

function DashboardBreakpointToolbar({ value, schema, onChange, onReset }) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef(null)
  const metadata = dashboardBreakpointMetadata(value)
  const configuration = schema.project.dashboardLayout?.breakpoints?.[value] || metadata
  const overrideCount = value === 'desktop' ? 0 : schema.components.filter(component => component.responsivePositions?.[value]).length

  useEffect(() => {
    if (!open) return
    const close = event => {
      if (event.type === 'keydown' && event.key !== 'Escape') return
      if (event.type === 'pointerdown' && menuRef.current?.contains(event.target)) return
      setOpen(false)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('pointerdown', close)
      document.removeEventListener('keydown', close)
    }
  }, [open])

  return <div className="sb-dashboard-breakpoint-toolbar" aria-label="Dashboard responsive breakpoint">
    <div className={`sb-view-menu sb-dashboard-preference-menu ${open ? 'is-open' : ''}`} ref={menuRef}>
      <HeaderMenuTrigger label="Preference" open={open} onToggle={setOpen} />
      {open && <div className="sb-view-menu-popover" role="menu" aria-label="Responsive dashboard preference">
        <div className="sb-view-menu-summary"><span>Current layout</span><strong>{metadata.label}</strong></div>
        <div className="sb-view-menu-divider" role="separator" />
        <DashboardBreakpointChoices value={value} schema={schema} onChange={breakpoint => { onChange(breakpoint); setOpen(false) }} />
      </div>}
    </div>
    <InfoPopover className="sb-dashboard-breakpoint-info" label="Responsive dashboard information" title="Responsive dashboard information" align="end" surfaceRole="dialog" dismissOnAction>
      <InfoPopoverIntro>{metadata.label} preference controls the canvas used for responsive editing and preview.</InfoPopoverIntro>
      <InfoPopoverSection title="LAYOUT"><dl><div><dt>Canvas</dt><dd>{configuration.width} × {configuration.height}</dd></div><div><dt>Columns</dt><dd>{configuration.columns}</dd></div><div><dt>Grid</dt><dd>{metadata.gridSize}px</dd></div></dl></InfoPopoverSection>
      <InfoPopoverSection title="OVERRIDES"><span>{value === 'desktop' ? 'Desktop is the canonical base layout.' : `${overrideCount} component override${overrideCount === 1 ? '' : 's'} on ${metadata.label}.`}</span>{value !== 'desktop' && <button type="button" onClick={onReset} disabled={!overrideCount}>Reset {metadata.label} overrides</button>}</InfoPopoverSection>
    </InfoPopover>
  </div>
}

function DashboardBreakpointChoices({ value, schema, onChange, disabled }) {
  return DASHBOARD_BREAKPOINTS.map(breakpoint => {
    const item = dashboardBreakpointMetadata(breakpoint)
    const width = schema.project.dashboardLayout?.breakpoints?.[breakpoint]?.width || item.width
    const selected = value === breakpoint
    return <button type="button" key={breakpoint} className={`sb-dashboard-breakpoint-option ${selected ? 'is-active' : ''}`} role="menuitemradio" aria-checked={selected} disabled={disabled} onClick={() => onChange(breakpoint)}><span><strong>{item.label}</strong><small>{width}px canvas</small></span>{selected && <span className="sb-check-icon" aria-hidden="true" />}</button>
  })
}

function moveResponsiveSelection(schema, selectedIds, dx, dy, breakpoint) {
  const layout = resolveResponsiveDashboard(schema, breakpoint)
  const rendered = schema.components.map(component => ({ ...component, position: layout.positions.get(component.id) || component.position }))
  const moved = moveSelection(rendered, selectedIds, dx, dy, layout.canvas)
  const movedById = new Map(moved.map(component => [component.id, component.position]))
  const selected = new Set(selectedIds)
  return schema.components.map(component => selected.has(component.id)
    ? { ...component, ...responsivePositionPatch(component, breakpoint, movedById.get(component.id) || component.position) }
    : component)
}

function arrangeResponsiveSelection(schema, selectedIds, action, breakpoint) {
  const layout = resolveResponsiveDashboard(schema, breakpoint)
  const rendered = schema.components.map(component => ({ ...component, position: layout.positions.get(component.id) || component.position }))
  const arranged = arrangeSelection(rendered, selectedIds, action)
  const arrangedById = new Map(arranged.map(component => [component.id, component.position]))
  const selected = new Set(selectedIds)
  return schema.components.map(component => selected.has(component.id)
    ? { ...component, ...responsivePositionPatch(component, breakpoint, arrangedById.get(component.id) || component.position) }
    : component)
}

function downloadExportArchive({ contentBase64, fileName }) {
  const bytes = Uint8Array.from(atob(contentBase64), character => character.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }))
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function FileMenu({ markupWorkspace, autoSave, onAutoSaveChange, dirty, revision, lastSavedAt, busy, onSave, onSaveBack, onPreview, onReview, canImportFlow, onImportFlow, exportFlowDisabled, onExportFlow, onSendWinccFlow, onImportWinccFlow, canPublish, onPublish, runtimeHref, nodeRedFlowEnabled = true, canExportRuntime = false, exportRuntimeDisabled = true, onOpenRuntimeDeployment, onExportWincc }) {
  const [open, setOpen] = useState(false)
  const [runtimePromptOpen, setRuntimePromptOpen] = useState(false)
  const rootRef = useRef(null)

  useEffect(() => {
    if (!open) return
    const closeOnOutsidePress = event => {
      if (!rootRef.current?.contains(event.target)) {
        setRuntimePromptOpen(false)
        setOpen(false)
      }
    }
    const closeOnEscape = event => {
      if (event.key === 'Escape') {
        setRuntimePromptOpen(false)
        setOpen(false)
      }
    }
    window.addEventListener('pointerdown', closeOnOutsidePress)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePress)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  const act = callback => {
    callback()
    setRuntimePromptOpen(false)
    setOpen(false)
  }

  const openRuntime = metricsEnabled => {
    setRuntimePromptOpen(false)
    setOpen(false)
    openApplicationRoute(runtimeHrefWithMetrics(runtimeHref, metricsEnabled))
  }

  const toggleFileMenu = next => {
    const resolved = typeof next === 'function' ? next(open) : next
    if (!resolved) setRuntimePromptOpen(false)
    setOpen(resolved)
  }

  return (
    <div className={`sb-view-menu sb-file-menu ${open ? 'is-open' : ''}`} ref={rootRef}>
      <HeaderMenuTrigger label="File" open={open} onToggle={toggleFileMenu} />
      {open && (
        <div className={`sb-view-menu-popover ${runtimePromptOpen ? 'has-runtime-submenu' : ''}`} role="menu" aria-label="File actions">
          <div className="sb-file-menu-status" role="status">
            <span className={`sb-save-state ${dirty ? 'is-dirty' : ''}`}>
              {dirty ? `Unsaved · Revision ${revision}` : `Revision ${revision}`}
            </span>
            {lastSavedAt && <small>Last saved {lastSavedAt.toLocaleTimeString()}</small>}
          </div>
          {markupWorkspace ? <>
            <ViewMenuItem label="Save" value="Ctrl+S" disabled={busy} onClick={() => act(onSave)} />
            <ViewMenuItem label="Save & Back to Builder" disabled={busy} onClick={() => act(onSaveBack)} />
          </> : <>
          <ViewMenuItem label="Autosave" value={autoSave ? 'On' : 'Off'} checked={autoSave} onClick={() => act(() => onAutoSaveChange(value => !value))} />
          <div className="sb-view-menu-divider" role="separator" />
          {nodeRedFlowEnabled && <>
            {canImportFlow && <ViewMenuItem label="Import Node-RED JSON" disabled={busy} onClick={() => act(onImportFlow)} />}
            <ViewMenuItem label="Export Node-RED JSON" disabled={busy || exportFlowDisabled} onClick={() => act(onExportFlow)} />
            {onSendWinccFlow && <ViewMenuItem label="Send to WinCC Builder" disabled={busy || exportFlowDisabled} onClick={() => act(onSendWinccFlow)} />}
            <div className="sb-view-menu-divider" role="separator" />
          </>}
          <ViewMenuItem label="Save" disabled={busy || !dirty} onClick={() => act(onSave)} />
          <ViewMenuItem label="Preview" onClick={() => act(onPreview)} />
          {onReview && <ViewMenuItem label="Review before publish" disabled={busy} onClick={() => act(onReview)} />}
          {canPublish && <ViewMenuItem label="Publish" disabled={busy} onClick={() => act(onPublish)} />}
          {onImportWinccFlow && <ViewMenuItem label="Import Node-RED JSON" disabled={busy} onClick={() => act(onImportWinccFlow)} />}
          {onExportWincc && <ViewMenuItem label="Export WinCC package" value="Unified V21" disabled={busy} onClick={() => act(onExportWincc)} />}
          {canExportRuntime && <>
            <div className="sb-view-menu-divider" role="separator" />
            <ViewMenuItem label="Deploy hosted runtime…" value={exportRuntimeDisabled ? 'Publish first' : undefined} disabled={busy || exportRuntimeDisabled} onClick={() => act(onOpenRuntimeDeployment)} />
          </>}
          {runtimeHref && (
            <div className="sb-runtime-file-entry" role="none">
              <ViewMenuItem label="Runtime" value={runtimePromptOpen ? 'Choose' : 'Open'} hasPopup expanded={runtimePromptOpen} onClick={() => setRuntimePromptOpen(value => !value)} />
              {runtimePromptOpen && <RuntimeLaunchMenu onChoose={openRuntime} />}
            </div>
          )}
          </>}
        </div>
      )}
    </div>
  )
}

function RuntimeLaunchMenu({ onChoose }) {
  const enableRef = useRef(null)

  useEffect(() => {
    enableRef.current?.focus()
  }, [])

  return (
    <div className="sb-runtime-launch-menu" role="menu" aria-label="Runtime metrics options">
      <button ref={enableRef} type="button" role="menuitem" onClick={() => onChoose(true)}>ENABLE METRICS</button>
      <button type="button" role="menuitem" onClick={() => onChoose(false)}>DISABLE METRICS</button>
    </div>
  )
}

function EditMenu({ canUndo, canRedo, canCut, canDuplicate, onUndo, onRedo, onCut, onDuplicate, canMarkup, onOpenMarkup }) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)

  useEffect(() => {
    if (!open) return
    const closeOnOutsidePress = event => {
      if (!rootRef.current?.contains(event.target)) setOpen(false)
    }
    const closeOnEscape = event => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('pointerdown', closeOnOutsidePress)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePress)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  const act = callback => {
    callback()
    setOpen(false)
  }

  return (
    <div className={`sb-view-menu sb-edit-menu ${open ? 'is-open' : ''}`} ref={rootRef}>
      <HeaderMenuTrigger label="Edit" open={open} onToggle={setOpen} />
      {open && (
        <div className="sb-view-menu-popover" role="menu" aria-label="Edit actions">
          <ViewMenuItem label="Undo" value="Ctrl+Z" disabled={!canUndo} onClick={() => act(onUndo)} />
          <ViewMenuItem label="Redo" value="Ctrl+Y" disabled={!canRedo} onClick={() => act(onRedo)} />
          <div className="sb-view-menu-divider" role="separator" />
          <ViewMenuItem label="Cut" value="Ctrl+X" disabled={!canCut} onClick={() => act(onCut)} />
          <ViewMenuItem label="Duplicate" value="Ctrl+D" disabled={!canDuplicate} onClick={() => act(onDuplicate)} />
          {onOpenMarkup && <><div className="sb-view-menu-divider" role="separator" />
          <ViewMenuItem label="Markup" icon={<MarkupIcon />} disabled={!canMarkup} onClick={() => act(onOpenMarkup)} /></>}
        </div>
      )}
    </div>
  )
}

function InsertMenu({ disabled, onInsert }) {
  const [open, setOpen] = useState(false)
  const menuRef = useRef(null)
  const fileRef = useRef(null)
  useEffect(() => {
    if (!open) return
    const dismiss = event => {
      if (event.type === 'keydown' ? event.key === 'Escape' : !menuRef.current?.contains(event.target)) setOpen(false)
    }
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', dismiss)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', dismiss)
    }
  }, [open])

  return <div className={`sb-view-menu sb-markup-insert-menu ${open ? 'is-open' : ''}`} ref={menuRef}>
    <HeaderMenuTrigger label="Insert" open={open} onToggle={setOpen} />
    {open && <div className="sb-view-menu-popover" role="menu" aria-label="Insert actions">
      <ViewMenuItem label="External Component…" value="SVG, PNG, JPG" disabled={disabled} onClick={() => { setOpen(false); fileRef.current?.click() }} />
    </div>}
    <input ref={fileRef} type="file" hidden aria-label="External component file" accept={designElementAccept} disabled={disabled} onChange={event => {
      const file = event.currentTarget.files?.[0]
      event.currentTarget.value = ''
      if (file) void onInsert(file)
    }} />
  </div>
}

function ViewMenu({
  canvas,
  boardTone,
  onBoardToneChange,
  gridSize,
  onGridSizeChange,
  showGrid,
  onShowGridChange,
  snapToGrid,
  onSnapToGridChange,
  smartGuides,
  onSmartGuidesChange,
  showRulers,
  onShowRulersChange,
  zoom,
  onZoomChange,
  preference,
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef(null)

  useEffect(() => {
    if (!open) return
    const closeOnOutsidePress = event => {
      if (!rootRef.current?.contains(event.target)) setOpen(false)
    }
    const closeOnEscape = event => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('pointerdown', closeOnOutsidePress)
    window.addEventListener('keydown', closeOnEscape)
    return () => {
      window.removeEventListener('pointerdown', closeOnOutsidePress)
      window.removeEventListener('keydown', closeOnEscape)
    }
  }, [open])

  const act = callback => {
    callback()
    setOpen(false)
  }
  const zoomOut = () => onZoomChange(value => Math.max(.5, value - .1))
  const zoomIn = () => onZoomChange(value => Math.min(2, value + .1))

  return (
    <div className={`sb-view-menu ${open ? 'is-open' : ''}`} ref={rootRef}>
      <HeaderMenuTrigger label="View" open={open} onToggle={setOpen} />
      {open && (
        <div className="sb-view-menu-popover" role="menu" aria-label="Canvas view options">
          <div className="sb-view-menu-summary">
            <span>Canvas</span>
            <strong>{canvas.width} × {canvas.height}</strong>
          </div>
          {preference && <>
            <DashboardViewPreference {...preference} onClose={() => setOpen(false)} />
            <div className="sb-view-menu-divider" role="separator" />
          </>}
          <ViewMenuItem
            label="Board appearance"
            value={boardTone === 'dark' ? 'Dark' : 'Light'}
            onClick={() => act(() => onBoardToneChange(boardTone === 'dark' ? 'light' : 'dark'))}
          />
          <div className="sb-view-menu-step" role="none">
            <label htmlFor="sb-view-grid-step">Grid step</label>
            <span>
              <input
                id="sb-view-grid-step"
                type="number"
                min="4"
                max="200"
                value={gridSize}
                onChange={event => onGridSizeChange(Math.max(4, Math.min(200, Number(event.target.value) || 20)))}
              />
              px
            </span>
          </div>
          <div className="sb-view-menu-divider" role="separator" />
          <ViewMenuItem label="Show grid" checked={showGrid} onClick={() => act(() => onShowGridChange(value => !value))} />
          <ViewMenuItem label="Snap to grid" checked={snapToGrid} onClick={() => act(() => onSnapToGridChange(value => !value))} />
          <ViewMenuItem label="Smart guides" checked={smartGuides} onClick={() => act(() => onSmartGuidesChange(value => !value))} />
          <ViewMenuItem label="Show rulers" checked={showRulers} onClick={() => act(() => onShowRulersChange(value => !value))} />
          <div className="sb-view-menu-divider" role="separator" />
          <ViewMenuItem label="Zoom out" value="Ctrl+−" onClick={() => act(zoomOut)} />
          <ViewMenuItem label="Zoom in" value="Ctrl++" onClick={() => act(zoomIn)} />
          <ViewMenuItem label="Fit canvas" value="Ctrl+0" onClick={() => act(() => onZoomChange(1))} />
          <div className="sb-view-menu-zoom" aria-live="polite">Current zoom <strong>{Math.round(zoom * 100)}%</strong></div>
        </div>
      )}
    </div>
  )
}

function DashboardViewPreference({ schema, value, onChange, onReset, layers, disabled, onClose }) {
  const [open, setOpen] = useState(false)
  const hasOverrides = value !== 'desktop' && layers.some(component => component.responsivePositions?.[value])
  return <>
    <ViewMenuItem label="Preference" value={dashboardBreakpointMetadata(value).label} hasPopup expanded={open} disabled={disabled} onClick={() => setOpen(previous => !previous)} />
    {open && <div className="sb-markup-preferences" role="menu" aria-label="Responsive dashboard preference">
      <DashboardBreakpointChoices value={value} schema={schema} disabled={disabled} onChange={breakpoint => { onChange(breakpoint); onClose() }} />
      {hasOverrides && <ViewMenuItem label="Reset markup overrides" disabled={disabled} onClick={() => { onReset(); onClose() }} />}
    </div>}
  </>
}

function HeaderMenuTrigger({ label, open, onToggle }) {
  return (
    <button
      type="button"
      className="sb-view-menu-trigger"
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={() => onToggle(value => !value)}
      onKeyDown={event => {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          onToggle(true)
        }
      }}
    >
      <span className="sb-menu-trigger-label">{label}</span>
      <i className="sb-menu-trigger-chevron" aria-hidden="true" />
    </button>
  )
}

function ViewMenuItem({ label, icon, value = '', checked, disabled = false, hasPopup = false, expanded, onClick }) {
  const isToggle = typeof checked === 'boolean'
  const displayValue = value || (isToggle ? (checked ? 'On' : 'Off') : '')
  return (
    <button
      type="button"
      className="sb-view-menu-item"
      role={isToggle ? 'menuitemcheckbox' : 'menuitem'}
      aria-checked={isToggle ? checked : undefined}
      aria-haspopup={hasPopup ? 'menu' : undefined}
      aria-expanded={hasPopup ? Boolean(expanded) : undefined}
      disabled={disabled}
      onClick={onClick}
    >
      <span className={icon ? 'sb-menu-icon-label' : undefined}>{icon}{label}</span>
      <small>{displayValue}</small>
    </button>
  )
}

function ProjectHome({ user, projects, busy, openingProject, onOpen, onCreated, onProjectsChanged, onProjectUpdated, onNotice, onSwitchWorkspace, onLogout, notice }) {
  const [showCreate, setShowCreate] = useState(false)
  const [showMembers, setShowMembers] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [showRuntimeWorkerSetup, setShowRuntimeWorkerSetup] = useState(false)
  const [showHidden, setShowHidden] = useState(false)
  const [menuProjectId, setMenuProjectId] = useState(null)
  const [actionBusyId, setActionBusyId] = useState(null)
  const [pinRequest, setPinRequest] = useState(null)
  const [workspaceSwitching, setWorkspaceSwitching] = useState(false)
  const canBuild = user.capabilities?.includes('builder.read')
  const canCreate = user.capabilities?.includes('project.create')
  const canManage = user.capabilities?.includes('project.manage')
  const canDelete = user.capabilities?.includes('project.delete')
  const runtimeOnly = !canBuild && user.capabilities?.includes('runtime.view')
  const activeWorkspace = user.workspaces?.find(workspace => workspace.current)
  const hiddenCount = projects.filter(project => project.hiddenAt).length
  const visibleProjects = showHidden ? projects : projects.filter(project => !project.hiddenAt)
  const chooseWorkspace = async event => {
    const workspaceId = event.target.value
    if (workspaceId === user.workspaceId) return
    setWorkspaceSwitching(true)
    try { await onSwitchWorkspace(workspaceId) } catch { /* The home notice shows the API error. */ } finally { setWorkspaceSwitching(false) }
  }
  const emptyProjectsMessage = runtimeOnly
    ? <>No projects are assigned in <strong>{activeWorkspace?.name || 'this workspace'}</strong>. Choose the linked workspace above if needed; otherwise ask an administrator to confirm the project assignment.</>
    : user.workspaces?.length > 1
      ? <>No projects exist in <strong>{activeWorkspace?.name || 'the active workspace'}</strong>. Choose another workspace above to see its projects.</>
      : 'No projects yet. Create the first SCADA or IoT Dashboard project.'

  const runAction = async (project, action) => {
    let payload = { projectId: project.id, action }
    if (action === 'rename') {
      const name = window.prompt('New project name', project.name)
      if (name === null || name.trim() === project.name) return
      payload = { ...payload, name: name.trim() }
    }
    if (action === 'delete') {
      const confirmation = window.prompt(`Delete “${project.name}” permanently?\n\nType the project slug to confirm: ${project.slug}`)
      if (confirmation === null) return
      if (confirmation.trim() !== project.slug) return onNotice({ type: 'error', text: 'Delete cancelled: project slug did not match.' })
    }
    setActionBusyId(project.id)
    try {
      if (action === 'delete') {
        await apiRequest(`/api/projects?id=${encodeURIComponent(project.id)}`, { method: 'DELETE', body: JSON.stringify({ projectId: project.id, confirmSlug: project.slug }) })
        localStorage.removeItem(recoveryKey(project.id))
        onNotice({ type: 'success', text: `${project.name} was permanently deleted.` })
      } else {
        await apiRequest(`/api/projects?id=${encodeURIComponent(project.id)}`, { method: 'PATCH', body: JSON.stringify(payload) })
        const message = action === 'rename'
          ? `Project renamed to ${payload.name}.`
          : action === 'hide'
            ? `${project.name} is now hidden.`
            : action === 'unhide'
              ? `${project.name} is visible again.`
              : `${project.name} is locked for this session.`
        onNotice({ type: 'success', text: message })
      }
      await onProjectsChanged()
    } catch (error) {
      onNotice({ type: 'error', text: error.message })
    } finally {
      setActionBusyId(null)
    }
  }

  const openForCurrentRole = project => {
    if (canBuild) return onOpen(project)
    if (!project.activeVersionId) {
      onNotice({ type: 'error', text: `${project.name} has not been published yet. Ask an administrator to publish it before operator access.` })
      return
    }
    globalThis.location.assign(`/runtime/${encodeURIComponent(project.slug)}`)
  }

  const requestOpen = project => {
    if (project.security?.pinEnabled && !project.security?.unlocked) {
      setPinRequest({ project, intent: 'open' })
      return
    }
    openForCurrentRole(project)
  }

  const requestSecurity = project => {
    setPinRequest({ project, intent: project.security?.pinEnabled && !project.security?.unlocked ? 'manage-after-unlock' : 'setup' })
  }

  return (
    <div className="sb-home">
      <header className="sb-home-header">
        <div className="sb-home-brand">
          <img className="sb-home-brand-logo" src="/logo-sb.png" alt="" aria-hidden="true" />
          <h1>Scamatic<span>.Builder</span></h1>
        </div>
        <div className="sb-user-chip"><UserSettingsMenu user={user} onManageUsers={() => setShowMembers(true)} onRuntimeWorkerSetup={() => setShowRuntimeWorkerSetup(true)} onChangePassword={() => setShowPassword(true)} onSwitchWorkspace={onSwitchWorkspace} onLogout={onLogout} /></div>
      </header>
      <main className="sb-home-scroll">
        <div className="sb-home-content">
          <div className="sb-home-lead">
            <div>
              <h2>{runtimeOnly ? 'Assigned runtimes' : 'Projects'}</h2>
              {runtimeOnly && <p>Operator access in {activeWorkspace?.name || 'the active workspace'}. Open a published project to start the runtime.</p>}
            </div>
            <div className="sb-home-actions">
              {user.workspaces?.length > 1 && <label className="sb-home-workspace-select"><span>Active workspace</span><select value={user.workspaceId} onChange={chooseWorkspace} disabled={busy || workspaceSwitching}>{user.workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name} · {workspace.role}</option>)}</select></label>}
              {canManage && hiddenCount > 0 && <button type="button" className={showHidden ? 'is-active' : ''} onClick={() => setShowHidden(value => !value)}>{showHidden ? 'Hide hidden projects' : `Show hidden (${hiddenCount})`}</button>}
            </div>
          </div>
          {notice && !notice.floating && <div className={`sb-notice ${notice.type}`}>{notice.text}</div>}
          <div className="sb-project-grid" aria-busy={Boolean(openingProject)}>
            {canCreate && <button type="button" className="sb-project-card-open" onClick={() => setShowCreate(true)} disabled={busy}>
              <img className="sb-project-icon" src="/icons8-add-folder.png" alt="" width="100" height="100" draggable="false" />
              <strong>New Project</strong>
            </button>}
            {visibleProjects.map(project => (
              <ProjectCard key={project.id} project={project} runtimeOnly={runtimeOnly} disabled={busy || actionBusyId === project.id}
                menuOpen={menuProjectId === project.id} onMenuChange={setMenuProjectId}
                canManage={canManage} canDelete={canDelete} onOpen={requestOpen} onAction={runAction} onSecurity={requestSecurity} />
            ))}
            {visibleProjects.length === 0 && <div className="sb-empty-projects">{projects.length === 0 ? emptyProjectsMessage : 'No visible projects. Use “Show hidden” to restore one.'}</div>}
          </div>
        </div>
      </main>
      {notice?.floating && <div className={`sb-builder-notice ${notice.type}`} role="status" aria-live="polite"><span>{notice.text}</span></div>}
      {openingProject && <div className="sb-opening-project"><div className="sb-opening-project-card" role="status"><span className="sb-spinner" aria-hidden="true" /><div><strong>Opening project…</strong><span>{openingProject.name}</span></div></div></div>}
      {showCreate && <CreateProjectModal onClose={() => setShowCreate(false)} onCreated={async project => { setShowCreate(false); await onCreated(project) }} />}
      {showMembers && <MemberAdminModal projects={projects} onClose={() => setShowMembers(false)} />}
      {showRuntimeWorkerSetup && <RuntimeWorkerSetupModal projects={projects} onProjectUpdated={onProjectUpdated} onClose={() => setShowRuntimeWorkerSetup(false)} />}
      {showPassword && <ChangePasswordModal onClose={() => setShowPassword(false)} onChanged={() => { setShowPassword(false); onNotice({ type: 'success', text: 'Password changed successfully. Other signed-in devices have been logged out.' }) }} />}
      {pinRequest && <ProjectPinModal
        project={pinRequest.project}
        mode={pinRequest.intent === 'setup' ? 'setup' : 'unlock'}
        canRecover={canManage}
        onClose={() => setPinRequest(null)}
        onUnlocked={async () => {
          const unlockedProject = { ...pinRequest.project, security: { ...pinRequest.project.security, unlocked: true } }
          await onProjectsChanged()
          if (pinRequest.intent === 'open') {
            setPinRequest(null)
            await openForCurrentRole(unlockedProject)
          } else {
            setPinRequest({ project: unlockedProject, intent: 'setup' })
          }
        }}
        onRecovered={async () => {
          const unlockedProject = { ...pinRequest.project, security: { ...pinRequest.project.security, unlocked: true } }
          await onProjectsChanged()
          setPinRequest(null)
          if (pinRequest.intent === 'open') await openForCurrentRole(unlockedProject)
          else onNotice({ type: 'success', text: `${pinRequest.project.name} security PIN was reset.` })
        }}
        onChanged={async message => {
          setPinRequest(null)
          await onProjectsChanged()
          onNotice({ type: 'success', text: message })
        }}
      />}
    </div>
  )
}

function UserSettingsMenu({ user, onManageUsers, onRuntimeWorkerSetup, onChangePassword, onSwitchWorkspace, onLogout }) {
  const [open, setOpen] = useState(false)
  const [switching, setSwitching] = useState(false)
  const rootRef = useRef(null)
  useEffect(() => {
    if (!open) return
    const close = event => {
      if (event.type === 'keydown' && event.key !== 'Escape') return
      if (event.type === 'pointerdown' && rootRef.current?.contains(event.target)) return
      setOpen(false)
      if (event.type === 'keydown') rootRef.current?.querySelector('.sb-settings-trigger')?.focus()
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', close)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', close) }
  }, [open])
  const act = action => { setOpen(false); action() }
  const switchWorkspace = async event => {
    const workspaceId = event.target.value
    if (workspaceId === user.workspaceId) return
    setSwitching(true)
    try {
      await onSwitchWorkspace(workspaceId)
      setOpen(false)
    } catch {
      // The project home displays the authoritative API error.
    } finally {
      setSwitching(false)
    }
  }
  return (
    <div className="sb-settings-menu" ref={rootRef}>
      <button type="button" className="sb-settings-trigger" aria-expanded={open} aria-controls="sb-user-settings" onClick={() => setOpen(value => !value)}><span className="sb-settings-gear" aria-hidden="true"></span>Settings<i aria-hidden="true" /></button>
      {open && <div id="sb-user-settings" className="sb-settings-popover" role="group" aria-label="User settings">
        <div className="sb-settings-identity"><span>{user.role}</span><div><strong>{user.displayName || 'SCADA user'}</strong><small>{user.email}</small></div></div>
        {user.workspaces?.length > 1 && <div className="sb-settings-section sb-workspace-switcher"><small>Active workspace</small><select aria-label="Active workspace" value={user.workspaceId} onChange={switchWorkspace} disabled={switching}>{user.workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name} · {workspace.role}</option>)}</select>{switching && <span>Switching workspace…</span>}</div>}
        <div className="sb-settings-section"><label htmlFor="sb-settings-theme">Appearance</label><ThemeToneSelect id="sb-settings-theme" /></div>
        <div className="sb-settings-divider" role="separator" />
        <div className="sb-settings-actions">
          {user.capabilities?.includes('members.manage') && <button type="button" onClick={() => act(onManageUsers)}>Manage users</button>}
          {user.capabilities?.includes('workspace.manage') && <button type="button" onClick={() => act(onRuntimeWorkerSetup)}>Runtime worker mode</button>}
          <button type="button" onClick={() => act(onChangePassword)}>Change password</button>
          <button type="button" className="danger" onClick={() => act(onLogout)}>Logout</button>
        </div>
      </div>}
    </div>
  )
}

function RuntimeWorkerSetupModal({ projects, onProjectUpdated, onClose }) {
  const [busyProjectId, setBusyProjectId] = useState(null)
  const [error, setError] = useState('')
  const [savedProjectId, setSavedProjectId] = useState(null)
  const [health, setHealth] = useState(null)
  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousOverflow }
  }, [])
  useEffect(() => {
    let disposed = false
    let retryTimer = null
    const refreshHealth = async () => {
      try {
        const data = await apiRequest('/health/data-plane/ready')
        if (!disposed) setHealth(data)
      } catch {
        if (!disposed) setHealth({ ok: false, status: 'unavailable' })
      } finally {
        if (!disposed) retryTimer = window.setTimeout(refreshHealth, 5000)
      }
    }
    void refreshHealth()
    return () => {
      disposed = true
      if (retryTimer != null) window.clearTimeout(retryTimer)
    }
  }, [])
  const alwaysOnCount = projects.filter(project => runtimeWorkerMode(project) === 'always-on').length
  const workerChecking = health == null
  const workerReady = health?.ok === true
  const updateProjectMode = async (project, nextMode) => {
    if (!RUNTIME_WORKER_MODES.includes(nextMode) || nextMode === runtimeWorkerMode(project)) return
    setBusyProjectId(project.id)
    setError('')
    setSavedProjectId(null)
    try {
      const data = await apiRequest(`/api/projects?id=${encodeURIComponent(project.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ projectId: project.id, action: 'set-runtime-worker-mode', runtimeWorkerMode: nextMode }),
      })
      onProjectUpdated(data.project)
      setSavedProjectId(project.id)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusyProjectId(null)
    }
  }
  return (
    <div className="sb-modal-backdrop" onMouseDown={() => { if (!busyProjectId) onClose() }}>
      <section className="sb-create-modal sb-isaac-setup-modal" role="dialog" aria-modal="true" aria-labelledby="runtime-worker-setup-title" onMouseDown={event => event.stopPropagation()}>
        <header className="sb-isaac-setup-header">
          <div className="sb-isaac-setup-heading"><span className="eyebrow">BACKGROUND RUNTIME</span><div className="sb-isaac-title-row"><h2 id="runtime-worker-setup-title">Worker mode</h2><InfoPopover className="sb-isaac-info" label="About runtime worker modes"><InfoPopoverIntro>The Windows Service and supervisor remain available in every mode. This setting controls each project's datasource connection lifecycle.</InfoPopoverIntro>{RUNTIME_WORKER_MODES.map(modeId => { const modeInfo = runtimeWorkerModeMetadata(modeId); return <InfoPopoverSection key={modeId} title={modeInfo.label}>{modeInfo.description}</InfoPopoverSection> })}</InfoPopover></div></div>
        </header>
        <div className={`sb-isaac-gateway-state ${workerChecking ? 'is-checking' : workerReady ? 'is-ready' : 'is-fallback'}`}>
          <strong>{workerChecking ? 'Checking runtime worker…' : workerReady ? 'Runtime worker ready' : 'Runtime worker unavailable'}</strong>
          <b>{alwaysOnCount} always on</b>
        </div>
        <div className="sb-isaac-project-list" aria-label="Project runtime worker modes">
          {projects.map(project => {
            const mode = runtimeWorkerMode(project)
            const locked = project.security?.pinEnabled && !project.security?.unlocked
            const pending = busyProjectId === project.id
            return <article key={project.id} className={`sb-isaac-project-row ${mode === 'always-on' ? 'is-selected' : ''} ${locked ? 'is-locked' : ''}`}>
              <span className={`sb-runtime-worker-mode-mark mode-${mode}`} aria-hidden="true" />
              <div className="sb-isaac-project-name"><strong>{project.name}</strong><code>/{project.slug}</code>{locked && <small>Unlock the project before changing its worker mode.</small>}</div>
              <div className="sb-isaac-project-status"><select className="sb-runtime-worker-mode-select" aria-label={`Runtime worker mode for ${project.name}`} value={mode} disabled={Boolean(busyProjectId) || locked} onChange={event => void updateProjectMode(project, event.target.value)}>{RUNTIME_WORKER_MODES.map(modeId => <option key={modeId} value={modeId}>{runtimeWorkerModeMetadata(modeId).label}</option>)}</select><span>{pending ? 'Saving…' : savedProjectId === project.id ? 'Saved' : project.activeVersionId ? 'Published' : 'Draft'}</span>{project.hiddenAt && <small>Hidden</small>}</div>
            </article>
          })}
          {projects.length === 0 && <div className="sb-isaac-empty">Create a project before configuring its runtime worker mode.</div>}
        </div>
        {error && <div className="sb-form-error" role="alert">{error}</div>}
        <footer className="sb-isaac-setup-footer"><button type="button" onClick={onClose} disabled={Boolean(busyProjectId)}>Done</button></footer>
      </section>
    </div>
  )
}

function ProjectCard({ project, runtimeOnly = false, disabled, menuOpen, onMenuChange, canManage, canDelete, onOpen, onAction, onSecurity }) {
  const rootRef = useRef(null)
  const menuTriggerRef = useRef(null)
  const menuId = useId()
  useEffect(() => {
    if (!menuOpen) return
    const close = event => {
      if (event.type === 'keydown' && event.key !== 'Escape') return
      if (event.type === 'pointerdown' && rootRef.current?.contains(event.target)) return
      if (event.type === 'keydown' && rootRef.current?.contains(document.activeElement)) menuTriggerRef.current?.focus()
      onMenuChange(null)
    }
    document.addEventListener('pointerdown', close)
    document.addEventListener('keydown', close)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', close) }
  }, [menuOpen, onMenuChange])
  const act = action => { onMenuChange(null); void onAction(project, action) }
  const wincc = projectOutputTarget(project) === WINCC_OUTPUT_TARGET
  const typeLabel = wincc ? 'WinCC Unified' : projectTypeMetadata(project).label
  const status = project.hiddenAt ? 'Hidden' : project.activeVersionId ? 'Published' : runtimeOnly ? 'Awaiting publish' : 'Draft only'
  return (
    <article className="sb-project-card" ref={rootRef} onBlur={event => {
      if (menuOpen && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) onMenuChange(null)
    }}>
      <button type="button" className="sb-project-card-open" onClick={() => onOpen(project)} disabled={disabled || (runtimeOnly && !project.activeVersionId)}>
        <img className="sb-project-icon" src="/icons8-project-folder.png" alt="" width="100" height="100" draggable="false" />
        <strong title={project.name}>{project.name}</strong>
      </button>
      <button ref={menuTriggerRef} type="button" className="sb-project-card-menu-trigger" aria-label={`Project details for ${project.name}`} aria-expanded={menuOpen} aria-controls={menuOpen ? menuId : undefined} disabled={disabled} onClick={() => onMenuChange(menuOpen ? null : project.id)}>
        {/* Phosphor Dots Three. MIT license in public/phosphor-license.txt. */}
        <svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">
          <path d="M140,128a12,12,0,1,1-12-12A12,12,0,0,1,140,128Zm56-12a12,12,0,1,0,12,12A12,12,0,0,0,196,116ZM60,116a12,12,0,1,0,12,12A12,12,0,0,0,60,116Z" />
        </svg>
      </button>
      {menuOpen && <div id={menuId} className="sb-project-card-menu">
        <dl className="sb-project-card-details">
          <dt>Type</dt><dd>{typeLabel}</dd>
          <dt>Path</dt><dd><code>/{project.slug}</code></dd>
          <dt>Canvas</dt><dd>{project.canvas.width} × {project.canvas.height}</dd>
          <dt>Status</dt><dd>{status}</dd>
          {project.security?.pinEnabled && <><dt>Security</dt><dd>{project.security.unlocked ? 'PIN unlocked' : 'PIN locked'}</dd></>}
        </dl>
        {(canManage || canDelete) && <div className="sb-project-card-actions">
          {canManage && <button type="button" onClick={() => act('rename')}>Rename</button>}
          {canManage && <button type="button" onClick={() => act(project.hiddenAt ? 'unhide' : 'hide')}>{project.hiddenAt ? 'Unhide' : 'Hide'}</button>}
          {canManage && <button type="button" onClick={() => { onMenuChange(null); onSecurity(project) }}>{project.security?.pinEnabled ? 'Manage security PIN' : 'Set security PIN'}</button>}
          {project.security?.pinEnabled && project.security?.unlocked && <button type="button" onClick={() => act('lock')}>Lock now</button>}
          {canDelete && <button type="button" className="danger" onClick={() => act('delete')}>Delete</button>}
        </div>}
      </div>}
    </article>
  )
}

function ProjectPinModal({ project, mode, canRecover, onClose, onUnlocked, onRecovered, onChanged }) {
  const unlockMode = mode === 'unlock'
  const [recovering, setRecovering] = useState(false)
  const [form, setForm] = useState({ pin: '', confirmPin: '', password: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async event => {
    event.preventDefault()
    setError('')
    if (!/^\d{6}$/.test(form.pin)) return setError('Enter exactly 6 digits.')
    if ((!unlockMode || recovering) && form.pin !== form.confirmPin) return setError('PIN confirmation does not match.')
    setBusy(true)
    try {
      await apiRequest(`/api/projects?id=${encodeURIComponent(project.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ projectId: project.id, action: recovering ? 'recover-pin' : unlockMode ? 'unlock' : 'set-pin', pin: form.pin, confirmPin: form.confirmPin, password: form.password }),
      })
      if (recovering) await onRecovered()
      else if (unlockMode) await onUnlocked()
      else await onChanged(project.security?.pinEnabled ? `${project.name} security PIN was changed.` : `${project.name} is now protected by a PIN.`)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
    }
  }
  const removePin = async () => {
    if (!window.confirm(`Remove PIN protection from “${project.name}”?`)) return
    setBusy(true); setError('')
    try {
      await apiRequest(`/api/projects?id=${encodeURIComponent(project.id)}`, { method: 'PATCH', body: JSON.stringify({ projectId: project.id, action: 'remove-pin' }) })
      await onChanged(`${project.name} PIN protection was removed.`)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="sb-modal-backdrop" onMouseDown={onClose}>
      <form className="sb-create-modal sb-project-pin-modal" onSubmit={submit} onMouseDown={event => event.stopPropagation()} aria-labelledby="project-pin-title" autoComplete="off">
        <div className="sb-project-pin-heading"><span className="sb-project-pin-icon" aria-hidden="true">{unlockMode && !recovering ? '◆' : '◇'}</span><div><span className="eyebrow">PROJECT SECURITY</span><h2 id="project-pin-title">{recovering ? 'Reset security PIN' : unlockMode ? `Unlock ${project.name}` : project.security?.pinEnabled ? 'Change security PIN' : 'Set security PIN'}</h2><p>{recovering ? 'Confirm your account password, then choose a new project PIN. Existing unlock sessions will be revoked.' : unlockMode ? 'Enter the project PIN to continue. Unlock applies only to your current signed-in session.' : 'Use a non-sequential 6-digit PIN. The PIN is hashed and never returned after saving.'}</p></div></div>
        {recovering && <label>Account password<input type="password" autoComplete="current-password" value={form.password} onChange={event => setForm(previous => ({ ...previous, password: event.target.value }))} autoFocus required /></label>}
        <label>{unlockMode && !recovering ? 'Project PIN' : 'New project PIN'}<input type="password" inputMode="numeric" pattern="[0-9]{6}" minLength="6" maxLength="6" value={form.pin} onChange={event => setForm(previous => ({ ...previous, pin: event.target.value.replace(/\D/g, '').slice(0, 6) }))} autoFocus={!recovering} required /></label>
        {(!unlockMode || recovering) && <label>Confirm project PIN<input type="password" inputMode="numeric" pattern="[0-9]{6}" minLength="6" maxLength="6" value={form.confirmPin} onChange={event => setForm(previous => ({ ...previous, confirmPin: event.target.value.replace(/\D/g, '').slice(0, 6) }))} required /></label>}
        {unlockMode && canRecover && <button type="button" className="sb-project-pin-recovery" onClick={() => { setRecovering(value => !value); setForm({ pin: '', confirmPin: '', password: '' }); setError('') }} disabled={busy}>{recovering ? 'Use existing project PIN' : 'Forgot PIN? Reset with account password'}</button>}
        {error && <div className="sb-form-error" role="alert">{error}</div>}
        <div className="sb-modal-actions sb-project-pin-actions">
          {!unlockMode && project.security?.pinEnabled ? <button type="button" className="danger" onClick={removePin} disabled={busy}>Remove PIN</button> : <span />}
          <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Please wait…' : recovering ? 'Reset and unlock' : unlockMode ? 'Unlock project' : 'Save PIN'}</button>
        </div>
      </form>
    </div>
  )
}

const MEMBER_ROLE_META = {
  ADMIN: { label: 'Administrator', icon: 'A', summary: 'Full workspace administration, publishing, audit, and user management.', scope: 'Workspace-wide access' },
  EDITOR: { label: 'Editor', icon: 'E', summary: 'Builds and validates projects, configures sources, and accesses runtime.', scope: 'All workspace projects' },
  OPERATOR: { label: 'Operator', icon: 'O', summary: 'Views assigned runtimes and can execute permitted control commands.', scope: 'Assigned projects only' },
  VIEWER: { label: 'Viewer', icon: 'V', summary: '', scope: 'Assigned projects only' },
  OWNER: { label: 'Owner', icon: 'O', summary: 'Full authority over workspace security and configuration.', scope: 'Workspace-wide access' },
}

function MemberAdminModal({ projects, onClose }) {
  const [members, setMembers] = useState([])
  const [form, setForm] = useState({ email: '', displayName: '', password: '', role: 'VIEWER', projectIds: [] })
  const [accountCheck, setAccountCheck] = useState({ state: 'idle', available: false })
  const [success, setSuccess] = useState('')
  const [error, setError] = useState(''); const [busy, setBusy] = useState(true)
  const [editingMember, setEditingMember] = useState(null)
  const [editBusy, setEditBusy] = useState(false)
  const [editError, setEditError] = useState('')
  const [directoryNotice, setDirectoryNotice] = useState('')
  const load = useCallback(async () => { setBusy(true); try { const data = await apiRequest('/api/members'); setMembers(data.members || []) } catch (requestError) { setError(requestError.message) } finally { setBusy(false) } }, [])
  useEffect(() => { load() }, [load])
  useEffect(() => {
    const email = form.email.trim().toLowerCase()
    if (!/^\S+@\S+\.\S+$/.test(email)) {
      setAccountCheck({ state: 'idle', available: false })
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      setAccountCheck({ state: 'checking', available: false })
      try {
        const data = await apiRequest(`/api/members?email=${encodeURIComponent(email)}`, { signal: controller.signal })
        setAccountCheck(data.account || { state: 'check_error', available: false, message: 'Unable to verify this account.' })
        if (data.account?.exists) setForm(previous => previous.email.trim().toLowerCase() === email ? { ...previous, displayName: data.account.displayName || '', password: '' } : previous)
      } catch (requestError) {
        if (requestError.name !== 'AbortError') setAccountCheck({ state: 'check_error', available: false, message: requestError.message })
      }
    }, 350)
    return () => { clearTimeout(timer); controller.abort() }
  }, [form.email])
  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousOverflow }
  }, [])
  const toggleProject = projectId => setForm(previous => ({ ...previous, projectIds: previous.projectIds.includes(projectId) ? previous.projectIds.filter(id => id !== projectId) : [...previous.projectIds, projectId] }))
  const startProjectEdit = member => {
    setEditingMember({ ...member, projectIds: Array.isArray(member.projectIds) ? member.projectIds.map(String) : [] })
    setEditError('')
    setDirectoryNotice('')
  }
  const toggleEditedProject = projectId => setEditingMember(previous => {
    if (!previous) return previous
    const normalizedProjectId = String(projectId)
    return {
      ...previous,
      projectIds: previous.projectIds.includes(normalizedProjectId)
        ? previous.projectIds.filter(id => id !== normalizedProjectId)
        : [...previous.projectIds, normalizedProjectId],
    }
  })
  const saveProjectAccess = async event => {
    event.preventDefault()
    if (!editingMember) return
    setEditBusy(true)
    setEditError('')
    setDirectoryNotice('')
    try {
      await apiRequest('/api/members', {
        method: 'PATCH',
        body: JSON.stringify({
          userId: editingMember.id,
          role: editingMember.role,
          status: editingMember.status,
          projectIds: editingMember.projectIds,
        }),
      })
      const memberLabel = editingMember.displayName || editingMember.email
      setEditingMember(null)
      setDirectoryNotice(`Project access updated for ${memberLabel}. Their previous sessions were closed so the new scope applies immediately.`)
      await load()
    } catch (requestError) {
      setEditError(requestError.message)
    } finally {
      setEditBusy(false)
    }
  }
  const setEmail = value => {
    setSuccess('')
    setError('')
    setAccountCheck({ state: 'idle', available: false })
    setForm(previous => ({ ...previous, email: value, displayName: '', password: '' }))
  }
  const submit = async event => {
    event.preventDefault()
    if (!accountCheck.available) return
    setBusy(true); setError(''); setSuccess('')
    try {
      const data = await apiRequest('/api/members', { method: 'POST', body: JSON.stringify(form) })
      setSuccess(data.message || 'Workspace member added.')
      setForm({ email: '', displayName: '', password: '', role: 'VIEWER', projectIds: [] })
      setAccountCheck({ state: 'idle', available: false })
      await load()
    } catch (requestError) {
      setError(requestError.message)
      if (requestError.result?.account) setAccountCheck(requestError.result.account)
      setBusy(false)
    }
  }
  const selectedRole = MEMBER_ROLE_META[form.role]
  const existingAccount = accountCheck.state === 'available'
  const newAccount = accountCheck.state === 'new_account'
  const accountCheckLabel = accountCheck.state === 'checking' ? 'CHECKING' : existingAccount ? 'LINK ACCOUNT' : newAccount ? 'NEW ACCOUNT' : accountCheck.available ? 'AVAILABLE' : 'VERIFY EMAIL'
  const initials = member => (member.displayName || member.email || '?').split(/\s+|@/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase()
  return (
    <div className="sb-modal-backdrop" onMouseDown={onClose}>
      <div className="sb-member-modal" role="dialog" aria-modal="true" aria-labelledby="member-dialog-title" onMouseDown={event => event.stopPropagation()}>
        <header className="sb-member-header">
          <div className="sb-member-heading"><div><span className="eyebrow">ACCESS CONTROL</span><h2 id="member-dialog-title">Workspace members</h2></div></div>
          <div className="sb-member-header-actions"><span className="sb-member-count"><strong>{members.length}</strong> {members.length === 1 ? 'member' : 'members'}</span><button type="button" className="sb-member-close" aria-label="Close member management" onClick={onClose}>×</button></div>
        </header>

        <section className="sb-member-directory" aria-labelledby="member-directory-title">
          <div className="sb-member-section-head"><div><h3 id="member-directory-title">Member directory</h3><p>Workspace role and account lifecycle status.</p></div><span>{members.filter(member => member.status === 'active').length} active</span></div>
          <div className="sb-member-list">
            {busy && members.length === 0 && <div className="sb-member-loading"><span className="sb-spinner" /> Loading members…</div>}
            {!busy && members.length === 0 && <div className="sb-member-empty">No workspace members found.</div>}
            {members.map(member => <article key={member.id} className={`sb-member-row ${editingMember?.id === member.id ? 'is-editing' : ''}`}><span className="sb-member-avatar" aria-hidden="true">{initials(member)}</span><span className="sb-member-identity"><strong>{member.displayName || member.email}</strong><small>{member.email}</small></span><span className={`sb-role-badge role-${member.role.toLowerCase()}`}>{MEMBER_ROLE_META[member.role]?.label || member.role}</span><span className={`sb-status-badge status-${member.status}`}>{member.status}</span>{['OPERATOR', 'VIEWER'].includes(member.role) ? <button type="button" className="sb-member-edit-trigger" onClick={() => startProjectEdit(member)} aria-label={`Edit assigned projects for ${member.displayName || member.email}`}><span>Edit projects</span><small>{member.projectIds?.length || 0} assigned</small></button> : <span className="sb-member-workspace-scope">Workspace-wide</span>}</article>)}
          </div>
          {editingMember && <form className="sb-member-access-editor" onSubmit={saveProjectAccess}>
            <div className="sb-member-access-editor-head"><div><span className="eyebrow">EDIT PROJECT ACCESS</span><h4>{editingMember.displayName || editingMember.email}</h4><p>{MEMBER_ROLE_META[editingMember.role]?.label} · {editingMember.email}</p></div><button type="button" onClick={() => { setEditingMember(null); setEditError('') }} disabled={editBusy}>Cancel</button></div>
            <div className="sb-scope-head"><div><h4>Assigned projects</h4><p>Checked projects are available in this member's workspace home and runtime.</p></div><span>{editingMember.projectIds.length}/{projects.length}</span></div>
            <div className="sb-project-assignment-list">{projects.map(project => {
              const projectId = String(project.id)
              const selected = editingMember.projectIds.includes(projectId)
              return <label className={`sb-project-assignment ${selected ? 'is-selected' : ''}`} key={project.id}><input type="checkbox" checked={selected} onChange={() => toggleEditedProject(projectId)} disabled={editBusy} /><span className="sb-project-assignment-icon" aria-hidden="true"><img src="/logo-sb.png" alt="" /></span><span><strong>{project.name}</strong><small>/{project.slug}</small></span><i>{selected ? <span className="sb-check-icon" aria-hidden="true" /> : '+'}</i></label>
            })}{projects.length === 0 && <p className="sb-member-empty">Create a project before assigning runtime access.</p>}</div>
            {editError && <div className="sb-form-error" role="alert">{editError}</div>}
            <footer className="sb-member-access-editor-footer"><p>Saving replaces the current assignment and closes the member's active sessions, so removed access cannot remain open.</p><button type="submit" className="primary" disabled={editBusy}>{editBusy ? 'Saving…' : 'Save project access'}</button></footer>
          </form>}
          {directoryNotice && <div className="sb-notice success sb-member-directory-notice" role="status">{directoryNotice}</div>}
        </section>

        <form className="sb-member-form" onSubmit={submit} autoComplete="off">
          <div className="sb-member-section-head"><div><span className="eyebrow">ACCOUNT CHECK</span><h3>Add a workspace member</h3><p>Verify the email first. New accounts receive credentials; existing accounts keep their current sign-in.</p></div><span className="sb-step-chip">{accountCheckLabel}</span></div>
          <div className="sb-member-form-layout">
            <div className="sb-member-fields">
              <label>Email address<span className="sb-field-help">Checked before submission</span><input type="email" autoComplete="off" maxLength="120" placeholder="name@company.com" value={form.email} onChange={event => setEmail(event.target.value)} required /></label>
              <label>Display name<span className="sb-field-help">{existingAccount ? 'Existing account identity' : 'Operator-facing identity'}</span><input autoComplete="off" maxLength="100" placeholder={existingAccount ? '' : 'e.g. Shift Supervisor'} value={form.displayName} onChange={event => setForm(previous => ({ ...previous, displayName: event.target.value }))} readOnly={existingAccount} disabled={!newAccount && !existingAccount} required={newAccount} /></label>
              <div className={`sb-account-check state-${accountCheck.state}`} role="status" aria-live="polite"><span className={accountCheck.available ? 'sb-check-icon' : undefined} aria-hidden="true">{accountCheck.available ? null : accountCheck.state === 'checking' ? '…' : accountCheck.state === 'idle' ? '?' : '!'}</span><div><strong>{accountCheck.state === 'idle' ? 'Enter an email to verify the account' : accountCheck.state === 'checking' ? 'Checking account availability…' : accountCheck.message}</strong>{existingAccount && <small>Password and profile remain owned by the existing account.</small>}{newAccount && <small>A temporary password is required for the first sign-in.</small>}</div></div>
              {newAccount ? <label>Temporary password<span className="sb-field-help">10–256 characters</span><input type="password" autoComplete="new-password" minLength="10" maxLength="256" placeholder="Enter a temporary password" value={form.password} onChange={event => setForm(previous => ({ ...previous, password: event.target.value }))} required /></label> : <div className="sb-existing-credentials"><div><strong>{existingAccount ? 'Existing credentials preserved' : 'Credentials pending email check'}</strong>{existingAccount && <small>The user signs in with their current password or Google account.</small>}</div></div>}
              <label>Workspace role<span className="sb-field-help">Defines capabilities and project scope</span><select value={form.role} onChange={event => setForm(previous => ({ ...previous, role: event.target.value, projectIds: [] }))}><option>ADMIN</option><option>EDITOR</option><option>OPERATOR</option><option>VIEWER</option></select></label>
              <div className="sb-role-summary"><span className={`sb-role-symbol role-${form.role.toLowerCase()}`}>{selectedRole.icon}</span><div><strong>{selectedRole.label}</strong>{selectedRole.summary && <p>{selectedRole.summary}</p>}<small>{selectedRole.scope}</small></div></div>
            </div>

            <div className="sb-member-scope">
              <div className="sb-scope-head"><div><span className="eyebrow">PROJECT SCOPE</span><h4>{['OPERATOR', 'VIEWER'].includes(form.role) ? 'Assigned projects' : 'Workspace coverage'}</h4></div>{['OPERATOR', 'VIEWER'].includes(form.role) && <span>{form.projectIds.length}/{projects.length}</span>}</div>
              {['OPERATOR', 'VIEWER'].includes(form.role) ? <div className="sb-project-assignment-list">{projects.map(project => <label className={`sb-project-assignment ${form.projectIds.includes(project.id) ? 'is-selected' : ''}`} key={project.id}><input type="checkbox" checked={form.projectIds.includes(project.id)} onChange={() => toggleProject(project.id)} /><span className="sb-project-assignment-icon" aria-hidden="true"><img src="/logo-sb.png" alt="" /></span><span><strong>{project.name}</strong><small>/{project.slug}</small></span><i>{form.projectIds.includes(project.id) ? <span className="sb-check-icon" aria-hidden="true" /> : '+'}</i></label>)}{projects.length === 0 && <p className="sb-member-empty">Create a project before assigning runtime access.</p>}</div> : <div className="sb-global-scope"><span aria-hidden="true">◇</span><strong>No project selection required</strong><p>{selectedRole.label} receives access to every project in this workspace according to its capability set.</p></div>}
            </div>
          </div>
          {success && <div className="sb-notice success" role="status">{success}</div>}
          {error && <div className="sb-form-error" role="alert">{error}</div>}
          <footer className="sb-member-form-footer"><p>{existingAccount ? 'Linking grants access only to this workspace and never changes the account password.' : 'Adding a member writes an RBAC audit event. Credentials are never returned after submission.'}</p><button type="submit" className="primary" disabled={busy || !accountCheck.available}><span aria-hidden="true">＋</span>{busy ? 'Saving…' : existingAccount ? 'Link existing account' : 'Create member'}</button></footer>
        </form>
      </div>
    </div>
  )
}

function CreateProjectModal({ onClose, onCreated }) {
  const [form, setForm] = useState(() => starterProjectForm(SCADA_PROJECT_TYPE))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const isScada = form.projectType === SCADA_PROJECT_TYPE
  const typeMetadata = projectTypeMetadata(form.projectType)
  const wincc = isScada && form.outputTarget === WINCC_OUTPUT_TARGET
  const set = (key, value) => setForm(previous => ({ ...previous, [key]: value }))
  const chooseType = projectType => setForm(previous => {
    const next = starterProjectForm(projectType)
    const untouchedStarter = ['WTP Mixer', 'Fleet Overview'].includes(previous.name)
    return {
      ...previous,
      projectType,
      width: next.width,
      height: next.height,
      name: untouchedStarter ? next.name : previous.name,
      slug: untouchedStarter ? next.slug : previous.slug,
    }
  })
  const submit = async event => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const body = { ...form, outputTarget: isScada ? form.outputTarget : DEFAULT_OUTPUT_TARGET }
      const data = await apiRequest('/api/projects', { method: 'POST', body: JSON.stringify(body) })
      await onCreated(data.project)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
    }
  }
  return <div className="sb-modal-backdrop sb-project-create-backdrop" onMouseDown={onClose}>
    <form className={'sb-create-modal sb-project-create-modal mode-' + form.projectType} onSubmit={submit} onMouseDown={event => event.stopPropagation()}>
      <header><span className="eyebrow">NEW PROJECT</span><h2>Create {typeMetadata.label} project</h2></header>
      <div className="sb-project-create-content" role="region" aria-label="Project details" tabIndex={0}>
        <fieldset className="sb-project-type-picker">
          <legend>Builder type</legend>
          {PROJECT_TYPES.map(type => {
            const selected = form.projectType === type
            return <button key={type} type="button" className={selected ? 'is-selected' : ''} aria-pressed={selected} onClick={() => chooseType(type)}>
              <span><strong>{projectTypeMetadata(type).builderLabel}</strong></span><i aria-hidden="true" />
            </button>
          })}
        </fieldset>
        {isScada && <label>
          Target
          <select value={form.outputTarget} onChange={event => set('outputTarget', event.target.value)}>
            <option value={DEFAULT_OUTPUT_TARGET}>SCAMATIC Independent</option>
            <option value={WINCC_OUTPUT_TARGET}>WinCC Unified PC · TIA Portal V21</option>
          </select>
        </label>}
        {wincc && <p className="sb-iot-create-note">Design a WinCC Unified screen and export the template, graphics, and scripts for TIA Portal V21.</p>}
        <label>Name<input value={form.name} onChange={event => setForm(previous => ({ ...previous, name: event.target.value, slug: slugify(event.target.value) }))} /></label>
        <label>Slug<input value={form.slug} onChange={event => set('slug', event.target.value)} /></label>
        <label>Description<textarea value={form.description} onChange={event => set('description', event.target.value)} /></label>
        <div className="sb-form-grid">
          <label>Canvas width<input type="number" value={form.width} onChange={event => set('width', Number(event.target.value))} /></label>
          <label>Canvas height<input type="number" value={form.height} onChange={event => set('height', Number(event.target.value))} /></label>
        </div>
        {!isScada && <div className="sb-iot-create-note">Direct ThingsBoard mode · Node-RED tools stay disabled · base SVG is optional.</div>}
      </div>
      <footer className="sb-project-create-footer">
        {error && <div className="sb-form-error" role="alert">{error}</div>}
        <div className="sb-modal-actions">
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Creating…' : 'Create ' + (wincc ? 'WinCC' : typeMetadata.label) + ' project'}</button>
        </div>
      </footer>
    </form>
  </div>
}

function starterProjectForm(projectType) {
  const metadata = projectTypeMetadata(projectType)
  const iot = projectType === IOT_DASHBOARD_PROJECT_TYPE
  const name = iot ? 'Fleet Overview' : 'WTP Mixer'
  return { name, slug: slugify(name), description: '', projectType, outputTarget: DEFAULT_OUTPUT_TARGET, width: metadata.canvas.width, height: metadata.canvas.height }
}

function ChangePasswordModal({ onClose, onChanged }) {
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [encoderOpen, setEncoderOpen] = useState(false)
  const [encoderSource, setEncoderSource] = useState('')
  const [encodedPassword, setEncodedPassword] = useState('')
  const set = (key, value) => setForm(previous => ({ ...previous, [key]: value }))
  const submit = async event => {
    event.preventDefault()
    setError('')
    if (form.newPassword.length < 10) return setError('New password must contain at least 10 characters.')
    if (form.newPassword === form.currentPassword) return setError('New password must be different from the current password.')
    if (form.newPassword !== form.confirmPassword) return setError('New password confirmation does not match.')
    setBusy(true)
    try {
      await apiRequest('/api/auth', { method: 'PATCH', body: JSON.stringify(form) })
      onChanged()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
    }
  }
  const generateEncodedPassword = () => {
    setError('')
    try {
      const encoded = encodeHardPassword(encoderSource)
      if (encoded.length < 10) return setError('Encoded password must contain at least 10 characters. Add more source characters.')
      if (encoded.length > 256) return setError('Encoded password exceeds the 256-character limit. Shorten the source.')
      setEncodedPassword(encoded)
    } catch (encoderError) {
      setEncodedPassword('')
      setError(encoderError.message)
    }
  }
  const useEncodedPassword = () => {
    setForm(previous => ({ ...previous, newPassword: encodedPassword, confirmPassword: encodedPassword }))
    setError('')
  }
  return (
    <div className="sb-modal-backdrop" onMouseDown={onClose}>
      <form className="sb-create-modal sb-password-modal" onSubmit={submit} onMouseDown={event => event.stopPropagation()} aria-labelledby="change-password-title">
        <div><span className="eyebrow">ACCOUNT SECURITY</span><h2 id="change-password-title">Change password</h2><p>Use at least 10 characters. Your current session stays active and all other sessions will be revoked.</p></div>
        <label>Current password<input type="password" autoComplete="current-password" value={form.currentPassword} onChange={event => set('currentPassword', event.target.value)} maxLength="256" required autoFocus /></label>
        <label>New password<input type="password" autoComplete="new-password" value={form.newPassword} onChange={event => set('newPassword', event.target.value)} minLength="10" maxLength="256" required /></label>
        <label>Confirm new password<input type="password" autoComplete="new-password" value={form.confirmPassword} onChange={event => set('confirmPassword', event.target.value)} minLength="10" maxLength="256" required /></label>
        <section className="sb-password-encoder">
          <button type="button" className="sb-password-encoder-toggle" aria-expanded={encoderOpen} onClick={() => setEncoderOpen(value => !value)}><span>Hard password encoder <small>Optional</small></span><i aria-hidden="true">{encoderOpen ? '−' : '+'}</i></button>
          {encoderOpen && <div className="sb-password-encoder-body">
            <p>This deterministic pattern is a convenience encoder, not encryption. The selected result is still securely hashed before storage.</p>
            <label>Letters and numbers only<input value={encoderSource} onChange={event => { setEncoderSource(event.target.value); setEncodedPassword('') }} maxLength="128" pattern="[A-Za-z0-9]+" spellCheck="false" /></label>
            <button type="button" onClick={generateEncodedPassword}>Generate encoded password</button>
            {encodedPassword && <div className="sb-password-encoder-result"><span>Generated result</span><code>{encodedPassword}</code><button type="button" className="primary" onClick={useEncodedPassword}>Use this password</button></div>}
          </div>}
        </section>
        {error && <div className="sb-form-error" role="alert">{error}</div>}
        <div className="sb-modal-actions"><button type="button" onClick={onClose} disabled={busy}>Cancel</button><button type="submit" className="primary" disabled={busy}>{busy ? 'Changing…' : 'Change password'}</button></div>
      </form>
    </div>
  )
}

function SvgUploader({ projectId, beforeUpload, onUploaded, onError }) {
  const [busy, setBusy] = useState(false)
  const upload = async event => { const file = event.target.files?.[0]; event.target.value = ''; if (!file) return; if (!file.name.toLowerCase().endsWith('.svg') || file.size > 5 * 1024 * 1024) return onError('Choose an SVG file smaller than 5 MB.'); setBusy(true); try { const ready = await beforeUpload?.(); if (!ready) throw new Error('Save the current draft before replacing the SVG.'); const data = await apiRequest('/api/svg', { method: 'POST', body: JSON.stringify({ projectId, svg: await file.text() }) }); onUploaded(data) } catch (error) { onError(error.message) } finally { setBusy(false) } }
  return <label className="sb-upload-button">{busy ? 'Sanitizing…' : 'Upload / replace base SVG'}<input type="file" accept=".svg,image/svg+xml" onChange={upload} disabled={busy} /></label>
}

function DesignElementUploader({ projectId, onUploaded, onError }) {
  const [busy, setBusy] = useState(false)
  const upload = async event => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setBusy(true)
    try {
      onUploaded(await uploadDesignElementFile(projectId, file))
    } catch (error) {
      onError(error.message)
    } finally {
      setBusy(false)
    }
  }
  return <label className="sb-add-element-button">{busy ? 'Uploading element…' : '+ Add Element'}<input type="file" accept={designElementAccept} onChange={upload} disabled={busy} /></label>
}

async function uploadDesignElementFile(projectId, file) {
  if (!/\.(png|jpe?g|svg)$/i.test(file.name) || file.size > 3 * 1024 * 1024) throw new Error('Choose a PNG, JPG, JPEG, or SVG file smaller than 3 MB.')
  const content = file.type === 'image/svg+xml' || /\.svg$/i.test(file.name) ? await file.text() : await fileAsBase64(file)
  const data = await apiRequest('/api/elements', { method: 'POST', body: JSON.stringify({ projectId, fileName: file.name, mimeType: file.type || mimeTypeFromName(file.name), content }) })
  return resolveDesignAsset(data.asset)
}

function fileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('Unable to read the selected image.'))
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '')
    reader.readAsDataURL(file)
  })
}

function mimeTypeFromName(name) {
  if (/\.png$/i.test(name)) return 'image/png'
  if (/\.jpe?g$/i.test(name)) return 'image/jpeg'
  if (/\.svg$/i.test(name)) return 'image/svg+xml'
  return ''
}

function MultiSelectionActions({ count, onArrange, onDuplicate, onDelete, onLock, onHide }) {
  const controls = [
    ['left', '⇤', 'Align left'], ['center-x', '↔', 'Align horizontal center'], ['right', '⇥', 'Align right'],
    ['top', '↥', 'Align top'], ['center-y', '↕', 'Align vertical center'], ['bottom', '↧', 'Align bottom'],
    ['distribute-x', '⋯', 'Distribute horizontally'], ['distribute-y', '⋮', 'Distribute vertically'],
  ]
  return <div className="sb-multi-actions"><p>{count} components selected. Drag one selected component to move the whole group.</p><div className="sb-arrange-grid">{controls.map(([action, icon, label]) => <button key={action} type="button" title={label} aria-label={label} disabled={action.startsWith('distribute') && count < 3} onClick={() => onArrange(action)}>{icon}</button>)}</div><button type="button" onClick={onDuplicate}>Duplicate selection</button><button type="button" onClick={onLock}>Lock selection</button><button type="button" onClick={onHide}>Hide selection</button><button type="button" className="danger" onClick={onDelete}>Delete selection</button></div>
}
function VersionList({ versions, activeVersionId, canRestore, busy = false, onRestore }) {
  const nextVersion = nextVersionNumber(versions)
  return <div className="sb-version-list">{versions.map(version => {
    const description = describeVersion(version, versions)
    const active = version.id === activeVersionId
    const createdAt = version.createdAt ? new Date(version.createdAt) : null
    const publishedAt = createdAt && Number.isFinite(createdAt.getTime()) ? createdAt : null
    return <div key={version.id} className={`sb-version-card ${active ? 'is-active' : ''} ${description.kind === 'restore' ? 'is-restore' : ''}`}>
      <div className="sb-version-card-summary">
        <div className="sb-version-heading"><strong>v{version.version}</strong>{description.kind === 'restore' && <b>RESTORED</b>}</div>
        <div className="sb-version-card-actions">
          {active && <span className="sb-check-icon sb-version-active-mark" role="img" aria-label="Active version" title="Active version" />}
          <InfoPopover className="sb-version-info" label={`Information for version ${version.version}`} title="Version information" align="end" surfaceRole="dialog" dismissOnAction>
            <InfoPopoverIntro>Published snapshot v{version.version} and its immutable history metadata.</InfoPopoverIntro>
            <InfoPopoverSection title="SNAPSHOT">{description.label}</InfoPopoverSection>
            <InfoPopoverSection title="PUBLISHED"><time dateTime={publishedAt?.toISOString()}>{publishedAt ? publishedAt.toLocaleString() : 'Legacy snapshot'}</time></InfoPopoverSection>
            <InfoPopoverSection title="STATUS">
              {active
                ? <span className="sb-version-active-note">This snapshot is currently active.</span>
                : canRestore && <button type="button" className="sb-version-restore" disabled={busy} title={`Create v${nextVersion} from v${version.version} and make it active`} onClick={() => onRestore(version)}>Restore → v{nextVersion}</button>}
            </InfoPopoverSection>
          </InfoPopover>
        </div>
      </div>
    </div>
  })}{versions.length === 0 && <p className="sb-muted">No published versions.</p>}</div>
}
function AuditList({ events }) {
  return <div className="sb-audit-list">{events.map(event => <article className="sb-audit-card" key={event.id}><header><b>{auditActionCategory(event.action)}</b><span>{String(event.targetType || 'event').toUpperCase()}</span></header><strong title={event.action}>{auditActionLabel(event.action)}</strong><code>{event.action}</code><footer><span title={event.actorId}>Actor · {event.actorId}</span><time>{event.timestamp ? new Date(event.timestamp).toLocaleString() : 'Unknown time'}</time></footer></article>)}{events.length === 0 && <p className="sb-muted">No audit events.</p>}</div>
}
function batchPatch(ids, patch, changeDraft) { const selected = new Set(ids); changeDraft(previous => ({ ...previous, components: previous.components.map(component => selected.has(component.id) ? { ...component, ...patch } : component) })) }
function ValidationPanel({ issues, onReview }) {
  const summary = validationSummary(issues)
  const preview = [...issues].sort((left, right) => (left.severity === 'error' ? 0 : 1) - (right.severity === 'error' ? 0 : 1)).slice(0, 3)
  return <div className="sb-validation-panel-summary">
    <div className={`sb-validation-panel-result ${summary.errors ? 'error' : summary.warnings ? 'warning' : 'ok'}`}>
      <span className={!summary.errors && !summary.warnings ? 'sb-check-icon sb-validation-ok-mark' : ''} aria-hidden="true">{summary.errors ? '!' : summary.warnings ? <i className="sb-validation-warning-icon" /> : ''}</span>
      <div><strong>{summary.errors ? 'Publish blocked' : summary.warnings ? 'Ready with warnings' : 'Ready to publish'}</strong><small>{summary.errors} errors · {summary.warnings} warnings</small></div>
    </div>
    {preview.length > 0 && <ul className="sb-issue-list">{preview.map((issue, index) => <li key={`${issue.code}-${issue.path}-${index}`} className={issue.severity}><span>{issue.message}</span>{issue.path && <code>{issue.path}</code>}</li>)}</ul>}
    {issues.length > preview.length && <small className="sb-validation-panel-more">+{issues.length - preview.length} more diagnostics</small>}
    <button type="button" className="sb-validation-review-button" onClick={onReview}>Open Validation Console</button>
  </div>
}

function BuilderBackButton({ onClick }) {
  return (
    <button type="button" className="sb-builder-back" onClick={onClick} aria-label="Kembali ke daftar proyek" title="Kembali ke daftar proyek">
      {/* Lucide Chevron Left. License in public/lucide-license.txt. */}
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m15 18-6-6 6-6" />
      </svg>
    </button>
  )
}

function CenteredState({ title }) { return <div className="sb-centered-state"><span className="sb-spinner" /><p>{title}</p></div> }
function slugify(value) { return value.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 80) }
