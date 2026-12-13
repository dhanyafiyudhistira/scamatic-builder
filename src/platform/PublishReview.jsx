import { useEffect, useMemo, useRef, useState } from 'react'
import { comparePublishedDraft, reviewSampleTags, reviewSampleValues } from '../../shared/publish-review.js'
import { DASHBOARD_BREAKPOINTS, dashboardBreakpointMetadata, resolveResponsiveDashboard, responsiveDashboardEnabled } from '../../shared/responsive-dashboard.js'
import { projectTypeOf } from '../../shared/project-type.js'
import { apiRequest } from './api.js'
import { BoardToneToggle } from './BoardTone.jsx'
import { MockControls } from './BuilderPanels.jsx'
import { resolveDesignAssets } from './desktop.js'
import { RuntimeCanvas } from './RuntimeCanvas.jsx'
import { ThemeToneSelect } from './ThemeTone.jsx'

export function PublishReview({
  project, draft, revision, dirty, svg, designAssets, initialBreakpoint, boardTone, onBoardToneChange, onClose,
}) {
  const heading = useRef(null)
  const [request, setRequest] = useState({ loading: true })
  const [attempt, setAttempt] = useState(0)
  const [breakpoint, setBreakpoint] = useState(initialBreakpoint)
  const [sampleOverrides, setSampleOverrides] = useState({})
  const [selectedId, setSelectedId] = useState(null)
  const published = request.snapshot
  const responsive = responsiveDashboardEnabled(draft) || responsiveDashboardEnabled(published?.schema)
  const layout = responsive ? breakpoint : 'desktop'

  useEffect(() => { heading.current?.focus() }, [])
  useEffect(() => {
    const controller = new AbortController()
    apiRequest(`/api/versions?projectId=${encodeURIComponent(project.id)}&view=active-review`, { signal: controller.signal })
      .then(async ({ snapshot }) => {
        if (controller.signal.aborted) return
        const hydrated = snapshot ? { ...snapshot, designAssets: await resolveDesignAssets(snapshot.designAssets) } : null
        if (!controller.signal.aborted) setRequest({ snapshot: hydrated })
      })
      .catch(error => { if (!controller.signal.aborted) setRequest({ error: error.message }) })
    return () => controller.abort()
  }, [project.id, attempt])

  const samples = useMemo(() => reviewSampleTags(published?.schema, draft), [published, draft])
  const values = useMemo(() => ({
    ...Object.fromEntries(samples.map(tag => [tag.id, tag.initialValue])),
    ...sampleOverrides,
  }), [samples, sampleOverrides])
  const publishedValues = useMemo(() => published ? reviewSampleValues(published.schema, values) : {}, [published, values])
  const draftValues = useMemo(() => reviewSampleValues(draft, values), [draft, values])
  const comparison = useMemo(() => published ? comparePublishedDraft(published, draft, layout) : null, [published, draft, layout])
  const canvasRatio = useMemo(() => {
    const canvases = comparison?.canvases || [resolveResponsiveDashboard(draft, layout).canvas]
    return Math.min(...canvases.map(canvas => canvas.width / canvas.height))
  }, [comparison, draft, layout])
  const selected = comparison?.changes.find(change => change.id === selectedId)

  function retry() {
    setRequest({ loading: true })
    setAttempt(value => value + 1)
  }

  return <main className={`sb-preview-page sb-review-page mode-${projectTypeOf(draft)}`}>
    <header className="sb-review-toolbar">
      <div>
        <h1 ref={heading} tabIndex={-1}>Review before publish</h1>
        <p>{project.name} · Read-only comparison</p>
      </div>
      <div className="sb-review-actions">
        {responsive && <label className="sb-review-layout">Layout
          <select value={layout} onChange={event => setBreakpoint(event.target.value)}>
            {DASHBOARD_BREAKPOINTS.map(id => <option key={id} value={id}>{dashboardBreakpointMetadata(id).label}</option>)}
          </select>
        </label>}
        <ThemeToneSelect />
        <BoardToneToggle value={boardTone} onChange={onBoardToneChange} />
        <button type="button" onClick={onClose}>Back to Builder</button>
      </div>
    </header>
    <div className="sb-review-content">
      <div className="sb-review-canvases" style={{ '--sb-review-canvas-ratio': canvasRatio }}>
        <ReviewPanel title="Active published version" detail={published ? `Version ${published.version}` : null}>
          {published && <RuntimeCanvas schema={published.schema} svg={published.svg} designAssets={published.designAssets}
            values={publishedValues} boardTone={boardTone} responsiveBreakpoint={layout} reviewOnly
            selectedIds={selected?.publishedTarget ? [selected.publishedTarget] : []} />}
          {request.loading && <p className="sb-review-state" role="status">Loading active published version…</p>}
          {request.error && <div className="sb-review-state">
            <p role="alert">{request.error}</p>
            <button type="button" onClick={retry}>Retry</button>
          </div>}
          {request.snapshot === null && <p className="sb-review-state" role="status">No version has been published yet.</p>}
        </ReviewPanel>
        <ReviewPanel title="Current draft" detail={dirty ? `Unsaved edits · Revision ${revision}` : `Revision ${revision}`}>
          <RuntimeCanvas schema={draft} svg={svg} designAssets={designAssets} values={draftValues}
            boardTone={boardTone} responsiveBreakpoint={layout} reviewOnly
            selectedIds={selected?.draftTarget ? [selected.draftTarget] : []} />
        </ReviewPanel>
      </div>
      {samples.length > 0 && <details className="sb-review-samples">
        <summary>Shared simulation values</summary>
        <MockControls tags={samples} values={values} onChange={update => setSampleOverrides(update(values))} />
      </details>}
      {comparison && <section className="sb-review-changes" aria-labelledby="sb-review-changes-title">
        <h2 id="sb-review-changes-title">Changes in this layout</h2>
        <div role="status">
          <p>{summarizeChanges(comparison.changes)}</p>
        </div>
        {comparison.project.length > 0 && <ul className="sb-review-project-changes">
          {comparison.project.map(detail => <ChangeDetail key={detail.label} detail={detail} />)}
        </ul>}
        {comparison.changes.length > 0 && <ul className="sb-review-change-list">
          {comparison.changes.map(change => <li key={change.id}>
            {change.publishedTarget || change.draftTarget
              ? <button type="button" className="sb-review-change-heading" aria-pressed={selected?.id === change.id}
                onClick={() => setSelectedId(current => current === change.id ? null : change.id)}>
                <ChangeHeading change={change} />
              </button>
              : <div className="sb-review-change-heading"><ChangeHeading change={change} /></div>}
            {change.details?.length > 0 && <ul>{change.details.map(detail => <ChangeDetail key={detail.label} detail={detail} />)}</ul>}
          </li>)}
        </ul>}
      </section>}
    </div>
  </main>
}

function ChangeHeading({ change }) {
  return <><strong>{change.name}</strong><span className={`sb-review-status is-${change.status}`}>{change.status}</span></>
}

function ReviewPanel({ title, detail, children }) {
  return <section className="sb-review-pane" aria-label={title}>
    <header><h2>{title}</h2>{detail && <span>{detail}</span>}</header>
    {children}
  </section>
}

function ChangeDetail({ detail }) {
  return <li>
    <strong>{detail.label}</strong>
    {detail.before !== undefined && <span>{detail.before} → {detail.after}</span>}
  </li>
}

function summarizeChanges(changes) {
  if (!changes.length) return 'No component changes in this layout.'
  const counts = { added: 0, changed: 0, removed: 0 }
  for (const change of changes) counts[change.status] += 1
  return Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(' · ')
}
