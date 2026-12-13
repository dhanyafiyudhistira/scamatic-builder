import { useEffect, useRef, useState } from 'react'
import deploymentTargets from '../../shared/runtime-deployment-targets.json'
import { validationNoticeDetails } from '../../shared/validation-notice.js'
const target = deploymentTargets.axum
const action = target.actions.start
const commands = action.commands.map(parts => parts.join(' ')).join('\n')

export function RuntimeDeploymentDialog({ projectName, onExport, onClose }) {
  const dialogRef = useRef(null)
  const [pending, setPending] = useState(null)
  const [feedback, setFeedback] = useState(null)

  useEffect(() => {
    const dialog = dialogRef.current
    dialog.showModal()
    return () => dialog.close()
  }, [])

  const exportZip = async () => {
    setPending('export')
    setFeedback(null)
    try {
      const result = await onExport('axum')
      setFeedback({ text: `${result.fileName} downloaded. Extract the ZIP and follow DEPLOY.md to configure the target.` })
    } catch (error) {
      setFeedback({ error: true, text: error.message, details: validationNoticeDetails(error.issues) })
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
    <p><strong>{target.label}</strong></p>
    <p>Extract the ZIP on your container host and configure the target environment using DEPLOY.md.</p>
    <pre aria-label="Deployment commands"><code>{commands}</code></pre>
    <p>{action.effect}</p>
    {feedback && <div className={feedback.error ? 'sb-runtime-deployment-error' : ''} role={feedback.error ? 'alert' : 'status'}>
      {feedback.text}
      {feedback.details?.length > 0 && <ul>{feedback.details.map(({ message, path }, index) => <li key={index}>{path && <code>{path} </code>}{message}</li>)}</ul>}
    </div>}
    <footer className="sb-modal-actions">
      <button type="button" onClick={onClose} disabled={Boolean(pending)}>Close</button>
      <button type="button" onClick={exportZip} disabled={Boolean(pending)}>{pending === 'export' ? 'Exporting…' : 'Export ZIP'}</button>
      <button type="button" className="primary" onClick={copyCommands} disabled={Boolean(pending)}>Copy command</button>
    </footer>
  </dialog>
}
