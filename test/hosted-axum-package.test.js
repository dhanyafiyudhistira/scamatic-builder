import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createProjectSchema, validateProjectSchema } from '../shared/project-schema.js'
import { createComponentInstance } from '../shared/component-registry.js'
import { createDeployment, digestJson, sha256 } from '../hosted-runtime/contract.js'
import { exportRuntimePackage, runtimePackageFiles } from '../hosted-runtime/export-package.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'scamatic-axum-bundle-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, 'dist-hosted'))
  writeFileSync(join(root, 'dist-hosted/index.html'), '<!doctype html><title>Published dashboard</title>')
  for (const name of ['package.json', 'LICENSE', 'hosted-runtime-rs']) {
    cpSync(new URL(`../${name}`, import.meta.url), join(root, name), {
      recursive: true,
      filter: source => basename(source) !== 'target',
    })
  }
  const project = { id: 'hosted-test', name: 'Hosted test', slug: 'hosted-test', projectType: 'iot-dashboard' }
  const schema = createProjectSchema(project)
  const version = { id: 'published-v1', projectId: project.id, version: 1, schema, checksum: digestJson(schema) }
  return { root, project, version, schema }
}

test('new hosted ZIPs default to the Axum and Tokio Linux runtime', t => {
  const { root, project, version } = fixture(t)
  const deployment = createDeployment({ project, version })
  const files = runtimePackageFiles(root, deployment)
  const manifest = JSON.parse(files.get('runtime-manifest.json'))
  assert.equal(manifest.target, 'axum')
  assert.equal(manifest.backend, 'axum-tokio')
  assert.deepEqual(JSON.parse(files.get('deployment.json')), deployment)
  assert.equal(String(files.get('deployment.sha256')).trim(), sha256(files.get('deployment.json')))
  const dockerfile = String(files.get('Dockerfile'))
  assert.match(dockerfile, /cargo build .*--locked --release/)
  assert.match(dockerfile, /ENTRYPOINT \["\/usr\/local\/bin\/scamatic-hosted-runtime"\]/)
  assert.doesNotMatch(dockerfile, /npm|node:/)
  assert.ok(files.has('hosted-runtime-rs/Cargo.lock'))
  assert.ok(files.has('hosted-runtime-rs/src/runtime.rs'))
  assert.ok(files.has('compose.yaml'))
  assert.equal(files.has('hosted-runtime/server.js'), false)
  assert.equal(files.has('package.json'), false)
  assert.equal(exportRuntimePackage(root, deployment).target, 'axum')
})

test('Axum exporter includes the published Simulation recipe and its Rust implementation', t => {
  const { root, project, version, schema } = fixture(t)
  schema.tags.push(
    { id: 'mode', name: 'Mode', path: 'Mode', sourceId: 'source_mock', access: 'read-write', dataType: 'string' },
    { id: 'motor', name: 'Motor', path: 'Motor', sourceId: 'source_mock', access: 'read-write', dataType: 'boolean' },
  )
  const button = createComponentInstance('control-button', { id: 'start-motor', canvas: schema.project.canvas, tagId: 'motor' })
  button.properties.rpcMethod = 'setMotor'
  const operation = createComponentInstance('operation-shifter', { id: 'operation', canvas: schema.project.canvas, tagId: 'mode' })
  operation.properties.controlledComponentIds = [button.id]
  operation.properties.autoSequence = [{ id: 'start', componentId: button.id, value: true, delayMs: 500, enabled: true }]
  schema.components.push(button, operation)
  version.checksum = digestJson(schema)
  const deployment = createDeployment({ project, version })
  const files = runtimePackageFiles(root, deployment)
  const published = JSON.parse(files.get('deployment.json'))
  assert.equal(published.policy, 'simulation')
  assert.deepEqual(published.payload.version.schema.components[1].properties.autoSequence, operation.properties.autoSequence)
  assert.ok(files.has('hosted-runtime-rs/src/operation.rs'))
  assert.equal(exportRuntimePackage(root, deployment).target, 'axum')
})

test('hosted MQTT exports a Monitor Only tag mapping with empty target credentials', t => {
  const { root, project, version, schema } = fixture(t)
  schema.project.runtimeProfile = 'monitor'
  schema.dataSources.push({ id: 'source_mqtt', type: 'mqtt', mqttTopic: 'mixing-unit/telemetry', environmentRef: 'production' })
  schema.tags.push({ id: 'level', name: 'Level', path: 'waterLevel', dataType: 'number', access: 'read', sourceId: 'source_mqtt' })
  const gauge = createComponentInstance('gauge', { id: 'tank', canvas: schema.project.canvas, tagId: 'level' })
  schema.components.push(gauge)
  version.checksum = digestJson(schema)
  const deployment = createDeployment({ project, version })
  const files = runtimePackageFiles(root, deployment)
  assert.equal(deployment.policy, 'monitor-only')
  assert.deepEqual(deployment.payload.connectors, [])
  assert.equal(deployment.payload.version.schema.dataSources[1].mqttTopic, 'mixing-unit/telemetry')
  assert.equal(deployment.payload.version.schema.components[0].binding.tagId, gauge.binding.tagId)
  assert.ok(files.has('hosted-runtime-rs/src/mqtt.rs'))
  assert.match(String(files.get('.env.example')), /^RUNTIME_MQTT_PASSWORD=$/m)
  assert.equal(files.has('.env'), false)
  assert.throws(() => exportRuntimePackage(root, deployment, 'node'), /MQTT sources require the Axum/)
})

test('MQTT rejects wildcard subscriptions and profiles with runtime commands', t => {
  const { schema } = fixture(t)
  schema.project.runtimeProfile = 'real'
  schema.dataSources.push({ id: 'mqtt', type: 'mqtt', mqttTopic: 'plant/+/telemetry', connectorRef: 'unrelated' })
  const codes = validateProjectSchema(schema).map(issue => issue.code)
  assert.ok(codes.includes('source.mqttTopic'))
  assert.ok(codes.includes('source.mqttProfile'))
  assert.ok(codes.includes('source.mqttConnector'))
})
