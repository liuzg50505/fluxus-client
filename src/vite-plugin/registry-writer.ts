import * as fs from 'node:fs'
import * as path from 'node:path'
import { groupRegistryEntries } from './registry-format.js'
import type { FluxusRegistryFileFormat, FluxusRegistryState } from './registry-builder.js'

export function resolveRegistryFileName(rootDir: string): string {
  const packageJsonPath = path.join(rootDir, 'package.json')
  if (!fs.existsSync(packageJsonPath)) {
    throw new Error(`Package file not found: ${packageJsonPath}`)
  }

  const rawContent = fs.readFileSync(packageJsonPath, 'utf-8')
  const pkg = JSON.parse(rawContent)
  const name = typeof pkg.name === 'string' ? pkg.name : ''
  const version = typeof pkg.version === 'string' ? pkg.version : ''

  if (!name) {
    throw new Error(`Invalid package name in ${packageJsonPath}`)
  }

  if (!version) {
    throw new Error(`Invalid package version in ${packageJsonPath}`)
  }

  return `${normalizeRegistryFileSegment(name)}-${normalizeRegistryFileSegment(version)}.json`
}

export function writeRegistrySnapshotToServer(
  serverRoot: string,
  registryFileName: string,
  registry: FluxusRegistryState,
  size: number
): string {
  const registryDir = path.join(serverRoot, 'fluxus_exec_registry')
  const registryPath = path.join(registryDir, registryFileName)
  fs.mkdirSync(registryDir, { recursive: true })
  writeRegistrySnapshot(registryPath, registry)
  console.log(`[fluxus-exec] Generated registry: ${registryPath} (${size} functions)`)
  return registryPath
}

export function writeRegistrySnapshot(
  registryPath: string,
  registry: FluxusRegistryState
) {
  const groupedRegistry = groupRegistrySnapshot(registry)
  writeRegistryFile(registryPath, groupedRegistry)
}

export function writeRegistryFile(
  registryPath: string,
  registry: FluxusRegistryFileFormat
) {
  const snapshot = JSON.stringify(registry, null, 2)
  const tempPath = `${registryPath}.tmp`

  try {
    fs.writeFileSync(tempPath, snapshot, 'utf-8')
    fs.renameSync(tempPath, registryPath)
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.rmSync(tempPath, { force: true })
      }
    } catch {
      // ignore cleanup errors
    }

    fs.writeFileSync(registryPath, snapshot, 'utf-8')
  }
}

function groupRegistrySnapshot(registry: FluxusRegistryState): FluxusRegistryFileFormat {
  return groupRegistryEntries(Object.entries(registry.functions), Object.entries(registry.constants))
}

function normalizeRegistryFileSegment(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^@+/, '')
    .replace(/\//g, '-')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')

  return normalized || 'registry'
}
