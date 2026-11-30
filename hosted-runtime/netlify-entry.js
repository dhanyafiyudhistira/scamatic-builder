import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import serverless from 'serverless-http'
import { createRuntimeApp } from './app.js'
import { readDeployment, deploymentProvisioner } from './provision.js'
import { verifyPackageFiles } from './package-integrity.js'

const functionPath = '/.netlify/functions/api/'

export function adaptNetlifyRuntime(app) {
  const handle = serverless(app, { binary: ['image/*', 'application/octet-stream'] })
  return (event, context) => {
    const originalPath = event.requestPath || event.path
    const path = originalPath?.startsWith(functionPath) ? `/api/${originalPath.slice(functionPath.length)}` : originalPath
    return handle({ ...event, requestPath: path }, context)
  }
}

let runtime

export function handler(event, context) {
  if (!runtime) {
    process.env.NODE_ENV ||= 'production'
    process.env.CONNECTOR_EXECUTION_MODE = 'serverless'
    process.env.CONNECTOR_PLATFORM_ENABLED = 'false'
    process.env.CONNECTOR_LIVE_COMMANDS_ENABLED = 'false'
    // Netlify's Windows CLI can place the bundled function and its files under a nested project path.
    const bundleRoot = typeof __dirname === 'string' ? resolve(__dirname, '../..') : null
    const root = [process.env.LAMBDA_TASK_ROOT, bundleRoot, process.cwd()].find(candidate => candidate && existsSync(resolve(candidate, 'runtime-manifest.json')))
    if (!root) throw new Error('Netlify runtime package files are missing.')
    const deployment = readDeployment(root)
    verifyPackageFiles(root, { portable: true })
    runtime = adaptNetlifyRuntime(createRuntimeApp({ deployment, root, ready: deploymentProvisioner(deployment) }))
  }
  return runtime(event, context)
}
