import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyPackageFiles } from './package-integrity.js'

export { verifyPackageFiles }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyPackageFiles(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
  console.log('Runtime package integrity verified.')
}
