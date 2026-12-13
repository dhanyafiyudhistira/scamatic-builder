import { useState } from 'react'
import { validHostedMqttTopic } from '../../shared/project-schema.js'

export function HostedMqttSources({ schema, onSchemaChange }) {
  const [editing, setEditing] = useState(false)
  const [sourceId, setSourceId] = useState('')
  const [topic, setTopic] = useState('')
  const sources = schema.dataSources.filter(source => source.type === 'mqtt')
  const selectable = schema.dataSources.filter(source => ['thingsboard', 'mqtt'].includes(source.type))
  const selected = selectable.find(source => source.id === sourceId)
  const atLimit = sources.length >= 8 && selected?.type !== 'mqtt'

  const selectSource = id => {
    setSourceId(id)
    setTopic(selectable.find(source => source.id === id)?.mqttTopic || '')
  }

  const save = event => {
    event.preventDefault()
    const mqttTopic = topic.trim()
    if (!validHostedMqttTopic(mqttTopic) || atLimit) return
    const source = { id: sourceId || `source_mqtt_${globalThis.crypto.randomUUID().slice(0, 8)}`, type: 'mqtt', mqttTopic, environmentRef: 'production', connectorRef: null }
    onSchemaChange(previous => ({
      ...previous,
      dataSources: sourceId
        ? previous.dataSources.map(item => item.id === sourceId ? source : item)
        : [...previous.dataSources, source],
    }))
    selectSource('')
    setEditing(false)
  }

  const remove = id => {
    onSchemaChange(previous => previous.tags.some(tag => tag.sourceId === id) ? previous : ({
      ...previous,
      dataSources: previous.dataSources.filter(source => source.id !== id),
    }))
    if (sourceId === id) selectSource('')
  }

  return <section className="sb-connector-list" aria-label="Hosted MQTT sources">
    {sources.map(source => {
      const tagCount = schema.tags.filter(tag => tag.sourceId === source.id).length
      return <article className="sb-connector-card" key={source.id}>
        <header className="sb-connector-card-header"><strong>Hosted MQTT</strong><small>{tagCount} tags</small></header>
        <code title={source.id}>{source.mqttTopic}</code>
        <div className="sb-connector-card-actions">
          <button type="button" onClick={() => { selectSource(source.id); setEditing(true) }}>Edit topic</button>
          <button type="button" disabled={tagCount > 0} title={tagCount > 0 ? 'Move tags using this source first.' : undefined} onClick={() => remove(source.id)}>Remove source</button>
        </div>
      </article>
    })}
    {editing ? <form className="sb-connector-card sb-connector-form" onSubmit={save}>
      <label>Source<select value={sourceId} onChange={event => selectSource(event.target.value)}>
        <option value="">New MQTT source</option>
        {selectable.map(source => <option value={source.id} key={source.id}>
          {source.type === 'thingsboard' ? 'Replace ThingsBoard' : 'Edit MQTT'} · {source.id}
        </option>)}
      </select></label>
      <label>MQTT topic<input value={topic} onChange={event => setTopic(event.target.value)} placeholder="mixing-unit/telemetry" maxLength={200} required /></label>
      <small>Use Monitor Only. Set the broker and credentials on the hosted runtime. Replacing a source preserves its tag mappings.</small>
      <div className="sb-connector-card-actions">
        <button type="submit" className="primary" disabled={atLimit || !validHostedMqttTopic(topic.trim())}>Save MQTT source</button>
        <button type="button" onClick={() => { selectSource(''); setEditing(false) }}>Cancel</button>
      </div>
    </form> : <button type="button" onClick={() => setEditing(true)}>Configure hosted MQTT</button>}
  </section>
}
