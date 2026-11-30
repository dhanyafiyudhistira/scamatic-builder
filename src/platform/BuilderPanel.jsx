import { useEffect, useState } from 'react'
import { InfoPopover } from './InfoPopover.jsx'

export function Panel({ title, titleInfo, description, children, collapsible = false, expandable = false, defaultOpen = true, storageKey }) {
  const [open, setOpen] = useState(() => {
    if (!collapsible) return true
    try {
      const stored = storageKey && globalThis.localStorage?.getItem(storageKey)
      return stored === null || stored === undefined ? defaultOpen : stored === 'open'
    } catch {
      return defaultOpen
    }
  })
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (!collapsible || !storageKey) return
    try { globalThis.localStorage?.setItem(storageKey, open ? 'open' : 'closed') } catch { /* Storage can be unavailable in private contexts. */ }
  }, [collapsible, open, storageKey])

  if (!collapsible) return <section className="sb-panel"><h3>{title}</h3>{children}</section>
  const toggleOpen = () => {
    if (open) setExpanded(false)
    setOpen(value => !value)
  }
  return (
    <section className={`sb-panel sb-collapsible-panel ${open ? 'is-open' : 'is-closed'} ${expandable ? 'is-expandable' : ''} ${expanded ? 'is-floating' : ''}`}>
      <div
        className={`sb-panel-heading ${titleInfo ? 'has-title-info' : ''}`}
        onClick={titleInfo ? event => {
          if (event.target.closest?.('.sb-info-popover, .sb-panel-expand')) return
          toggleOpen()
        } : undefined}
      >
        {titleInfo ? (
          <>
            <div className="sb-panel-heading-copy">
              <button type="button" className="sb-panel-title-toggle" aria-expanded={open}><strong>{title}</strong></button>
              {description && <small>{description}</small>}
            </div>
            <div className="sb-panel-heading-controls">
              <InfoPopover className="sb-panel-title-info" label={`Information about ${title}`} title={`${title} information`} align="end">
                {titleInfo}
              </InfoPopover>
              <i className="sb-panel-chevron" aria-hidden="true" />
            </div>
          </>
        ) : (
          <button type="button" className="sb-panel-toggle" aria-expanded={open} onClick={toggleOpen}>
            <span><strong>{title}</strong>{description && <small>{description}</small>}</span>
            <i aria-hidden="true" />
          </button>
        )}
        {expandable && open && (
          <button
            type="button"
            className="sb-panel-expand"
            aria-label={expanded ? `Return ${title} to sidebar` : `Expand ${title} into floating window`}
            aria-pressed={expanded}
            title={expanded ? 'Return to sidebar' : 'Expand into floating window'}
            onClick={() => setExpanded(value => !value)}
          >
            <span className="sb-panel-expand-icon" aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="sb-panel-body" hidden={!open}>{children}</div>
    </section>
  )
}
