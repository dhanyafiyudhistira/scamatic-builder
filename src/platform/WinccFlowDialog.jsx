import { useEffect, useRef, useState } from 'react'
import { COMPONENT_REGISTRY } from '../../shared/component-registry.js'
import { describeWinccReference } from '../../shared/wincc-flow.js'
import { previewWinccFlow, WINCC_FLOW_MAX_BYTES } from './wincc-flow-engine.js'

export function WinccFlowDialog({ flow, projects, onCreate, onApply, onUnlock, onClose }) {
  const dialog = useRef(null)
  const transferring = flow != null
  const [report, setReport] = useState(null)
  const [selection, setSelection] = useState([])
  const [projectId, setProjectId] = useState(() => projects[0]?.id || (onCreate ? 'new' : ''))
  const [newName, setNewName] = useState('')
  const [created, setCreated] = useState(null)
  const [lockedId, setLockedId] = useState(null)
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(transferring)
  const [error, setError] = useState('')
  const pickedProject = created || projects.find(project => project.id === projectId)
  const creating = !created && projectId === 'new'
  const showPin = Boolean(pickedProject && (lockedId === pickedProject.id || (pickedProject.security?.pinEnabled && !pickedProject.security.unlocked)))
  const targetReady = !transferring || (creating ? newName.trim().length >= 2 : Boolean(pickedProject))

  useEffect(() => {
    const element = dialog.current
    element.showModal()
    return () => element.close()
  }, [])

  function present(nextReport) {
    setReport(nextReport)
    setSelection(nextReport.widgets.map(widget => widget.key))
  }

  useEffect(() => {
    if (flow == null) return
    let active = true
    previewWinccFlow(flow).then(result => { if (active) present(result) })
      .catch(failure => { if (active) setError(failure.message) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [flow])

  async function chooseFile(event) {
    const file = event.target.files?.[0]
    if (!file) return
    event.target.value = ''
    setReport(null)
    setSelection([])
    setError('')
    if (file.size > WINCC_FLOW_MAX_BYTES) return setError('Flow JSON exceeds the 2 MB import limit.')
    setLoading(true)
    try {
      present(await previewWinccFlow(await file.arrayBuffer()))
    } catch (failure) {
      setError(failure.message)
    } finally {
      setLoading(false)
    }
  }

  async function submit(event) {
    event.preventDefault()
    if (busy || loading || !selection.length || !targetReady) return
    setError('')
    setBusy(true)
    let destination = pickedProject
    try {
      if (creating) {
        destination = await onCreate(newName.trim())
        setCreated(destination)
      }
      if (showPin) {
        await onUnlock(destination.id, pin)
        setPin('')
        setLockedId(null)
      }
      const selected = new Set(selection)
      await onApply(report.widgets.filter(widget => selected.has(widget.key)), destination)
    } catch (failure) {
      if (failure.code === 'PROJECT_LOCKED' && destination) setLockedId(destination.id)
      setError(failure.message)
    } finally {
      setBusy(false)
    }
  }

  function toggle(key) {
    setSelection(previous => previous.includes(key) ? previous.filter(value => value !== key) : [...previous, key])
  }

  return <dialog ref={dialog} className="sb-flow-import-modal sb-wincc-flow-dialog" aria-labelledby="sb-wincc-flow-title" onCancel={event => {
    event.preventDefault()
    if (!busy) onClose()
  }}>
    <form onSubmit={submit}>
      <header className="sb-flow-import-header">
        <div><h2 id="sb-wincc-flow-title">{transferring ? 'Send to WinCC Builder' : 'Import Node-RED JSON'}</h2>
          {report && <p>{report.flowName} · {report.widgets.length} supported widgets</p>}</div>
        <button type="button" className="sb-flow-import-close" aria-label="Close flow import" disabled={busy} onClick={onClose}><span aria-hidden="true" /></button>
      </header>
      <div className="sb-wincc-flow-content">
        {!transferring && <label>Node-RED flow JSON<input type="file" accept=".json,application/json" disabled={busy || loading} onChange={chooseFile} /></label>}
        {transferring && <label>Destination WinCC project
          <select value={created ? 'new' : projectId} disabled={busy || Boolean(created)} onChange={event => { setProjectId(event.target.value); setPin(''); setError('') }}>
            <option value="">Choose a WinCC project</option>
            {projects.map(project => <option key={project.id} value={project.id}>{project.name} · /{project.slug}</option>)}
            {onCreate && <option value="new">Create a WinCC project</option>}
          </select>
        </label>}
        {creating && <label>New project name<input value={newName} onChange={event => setNewName(event.target.value)} minLength={2} maxLength={80} disabled={busy} required /></label>}
        {created && <p className="sb-muted">Destination created · {created.name}</p>}
        {showPin && <label>Destination project PIN<input type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} onChange={event => setPin(event.target.value.replace(/\D/g, ''))} disabled={busy} required /></label>}
        {loading && <p role="status">Analyzing flow…</p>}
        {report?.widgets.length > 0 && <fieldset className="sb-wincc-flow-widgets">
          <legend>Widgets to import</legend>
          {report.widgets.map(widget => <label key={widget.key}>
            <input type="checkbox" disabled={busy} checked={selection.includes(widget.key)} onChange={() => toggle(widget.key)} />
            <span><strong>{widget.name}</strong><small>{COMPONENT_REGISTRY[widget.type]?.label}{widget.reference && ` · ${describeWinccReference(widget.reference)}`}</small></span>
          </label>)}
        </fieldset>}
        {report && !report.widgets.length && <p role="status">This flow contains no supported WinCC widgets.</p>}
        {report?.skippedWidgets > 0 && <p className="sb-muted">{report.skippedWidgets} hidden or unsupported widget(s) will be skipped.</p>}
        {error && <div className="sb-form-error" role="alert">{error}</div>}
      </div>
      <footer className="sb-flow-import-footer">
        <button type="button" disabled={busy} onClick={onClose}>Cancel</button>
        <span>{selection.length ? `${selection.length} selected · editable in the WinCC draft` : ''}</span>
        <button type="submit" className="primary" disabled={busy || loading || !selection.length || !targetReady || (showPin && pin.length !== 6)}>
          {busy ? 'Importing…' : transferring ? 'Import & open WinCC' : 'Import selected'}
        </button>
      </footer>
    </form>
  </dialog>
}
