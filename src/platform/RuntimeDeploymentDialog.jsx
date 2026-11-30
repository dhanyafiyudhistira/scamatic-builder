import { useEffect, useRef, useState } from 'react'
import deploymentTargets from '../../shared/runtime-deployment-targets.json'
import { validationNoticeDetails } from '../../shared/validation-notice.js'
import { desktopInfo, isDesktopApp, openRuntimeDeploymentTerminal } from './desktop.js'

export function RuntimeDeploymentDialog({ projectName, onExport, onClose }) {
  const dialogRef = useRef(null)
  const [targetId, setTargetId] = useState('vercel')
  const [actionId, setActionId] = useState('preview')
  const [terminalAvailable, setTerminalAvailable] = useState(false)
  const [pending, setPending] = useState(null)
  const [feedback, setFeedback] = useState(null)
  const target = deploymentTargets[targetId]
  const actions = Object.entries(target.actions)
  const action = target.actions[actionId]
  const commands = action.commands.map(parts => parts.join(' ')).join('\n')

  useEffect(() => {
    const dialog = dialogRef.current
    dialog.showModal()
    return () => dialog.close()
  }, [])

  useEffect(() => {
    if (!isDesktopApp()) return
    let active = true
    desktopInfo().then(info => {
      if (active) setTerminalAvailable(Boolean(info.runtimeDeploymentTerminal))
    }).catch(() => {})
    return () => { active = false }
  }, [])

  const changeTarget = event => {
    const next = event.target.value
    setTargetId(next)
    setActionId(Object.keys(deploymentTargets[next].actions)[0])
    setFeedback(null)
  }

  const exportZip = async () => {
    setPending('export')
    setFeedback(null)
    try {
      const result = await onExport(targetId)
      setFeedback({ text: `${result.fileName} downloaded. Extract the ZIP and follow DEPLOY.md to configure the target.` })
    } catch (error) {
      setFeedback({ error: true, text: error.message, details: validationNoticeDetails(error.issues) })
    } finally {
      setPending(null)
    }
  }

  const openTerminal = async () => {
    setPending('terminal')
    setFeedback(null)
    try {
      const opened = await openRuntimeDeploymentTerminal(targetId, actionId)
      setFeedback({ text: opened ? 'Terminal opened. Follow the CLI prompts and check its output for the result.' : 'Terminal access cancelled.' })
    } catch (error) {
      setFeedback({ error: true, text: error?.message || String(error) })
    } finally {
      setPending(null)
    }
  }

  const copyCommands = async () => {
    try {
      await navigator.clipboard.writeText(commands)
      setFeedback({ text: 'Commands copied.' })
    } catch {
      setFeedback({ error: true, text: 'Clipboard access is unavailable. Select the commands above to copy them.' })
    }
  }

  return <dialog ref={dialogRef} className="sb-create-modal sb-runtime-deployment" aria-labelledby="sb-runtime-deployment-title" onCancel={event => {
    event.preventDefault()
    if (!pending) onClose()
  }}>
    <header>
      <h2 id="sb-runtime-deployment-title">Deploy hosted runtime</h2>
      <p>{projectName} · Published version</p>
    </header>
    <div className="sb-runtime-deployment-fields">
      <label>Hosting target<select value={targetId} onChange={changeTarget} disabled={Boolean(pending)}>
        {Object.entries(deploymentTargets).map(([id, option]) => <option key={id} value={id}>{option.label}</option>)}
      </select></label>
      <label>CLI action<select value={actionId} disabled={Boolean(pending) || actions.length === 1} onChange={event => {
        setActionId(event.target.value)
        setFeedback(null)
      }}>
        {actions.map(([id, option]) => <option key={id} value={id}>{option.label}</option>)}
      </select></label>
    </div>
    <p>Export and extract the ZIP, then configure the target environment using DEPLOY.md.</p>
    {target.install && <p>If the provider CLI is missing, install it with <code>{target.install}</code>.</p>}
    <pre aria-label="Deployment commands"><code>{commands}</code></pre>
    <p>{action.effect}</p>
    <p>{terminalAvailable ? 'Select the extracted folder and confirm terminal access in the Windows prompt.' : 'Run these commands from the extracted folder in your terminal.'}</p>
    {feedback && <div className={feedback.error ? 'sb-runtime-deployment-error' : ''} role={feedback.error ? 'alert' : 'status'}>
      {feedback.text}
      {feedback.details?.length > 0 && <ul>{feedback.details.map(({ message, path }, index) => <li key={index}>{path && <code>{path} </code>}{message}</li>)}</ul>}
    </div>}
    <footer className="sb-modal-actions">
      <button type="button" onClick={onClose} disabled={Boolean(pending)}>Close</button>
      <button type="button" onClick={exportZip} disabled={Boolean(pending)}>{pending === 'export' ? 'Exporting…' : 'Export ZIP'}</button>
      {terminalAvailable
        ? <button type="button" className="primary" onClick={openTerminal} disabled={Boolean(pending)}>{pending === 'terminal' ? 'Waiting for permission…' : 'Open deployment terminal'}</button>
        : <button type="button" className="primary" onClick={copyCommands} disabled={Boolean(pending)}>Copy commands</button>}
    </footer>
  </dialog>
}
