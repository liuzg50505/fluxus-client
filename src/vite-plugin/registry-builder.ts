import { groupRegistryEntries } from './registry-format.js'
import type {
  FluxusConstantRegistryEntry,
  FluxusRegistryEntry,
  FluxusRegistryFileFormat,
} from '@fluxus/protocol'

export type {
  FluxusConstantRegistryEntry,
  FluxusRegistryEntry,
  FluxusRegistryFileFormat,
} from '@fluxus/protocol'

export type FluxusRegistryFunctionSnapshot = Record<string, FluxusRegistryEntry>
type FluxusRegistryEntryInput = Omit<
  FluxusRegistryEntry,
  'capturedFunctionRefs' | 'capturedConstantRefs' | 'params' | 'kind'
> & Partial<Pick<FluxusRegistryEntry, 'capturedFunctionRefs' | 'capturedConstantRefs' | 'params' | 'kind'>>

export type FluxusRegistryState = {
  functions: FluxusRegistryFunctionSnapshot
  constants: Record<string, FluxusConstantRegistryEntry>
}

export function sortRegistryEntries<T extends { sourceFile: string }>(map: Map<string, T>): Record<string, T> {
  const sortedEntries = Array.from(map.entries()).sort((a, b) => {
    const sourceCompare = a[1].sourceFile.localeCompare(b[1].sourceFile)
    if (sourceCompare !== 0) {
      return sourceCompare
    }
    return a[0].localeCompare(b[0])
  })

  const record: Record<string, T> = {}
  for (const [key, value] of sortedEntries) {
    record[key] = value
  }

  return record
}

export class FluxusRegistryBuilder {
  private entries = new Map<string, FluxusRegistryEntry>()
  private constants = new Map<string, FluxusConstantRegistryEntry>()

  clear() {
    this.entries.clear()
    this.constants.clear()
  }

  registerExec(functionId: string, entry: FluxusRegistryEntryInput) {
    this.entries.set(functionId, normalizeRegistryEntry(entry, 'exec'))
  }

  registerTask(functionId: string, entry: FluxusRegistryEntryInput) {
    this.entries.set(functionId, normalizeRegistryEntry(entry, 'task'))
  }

  registerFunc(functionId: string, entry: FluxusRegistryEntryInput) {
    this.entries.set(functionId, normalizeRegistryEntry(entry, 'func'))
  }

  registerConstant(constantKey: string, entry: FluxusConstantRegistryEntry) {
    this.constants.set(constantKey, entry)
  }

  get size(): number {
    return this.entries.size + this.constants.size
  }

  snapshot(): FluxusRegistryState {
    return {
      functions: sortRegistryEntries(this.entries),
      constants: sortRegistryEntries(this.constants),
    }
  }

  snapshotByKind(): FluxusRegistryFileFormat {
    return groupRegistryEntries(this.entries.entries(), this.constants.entries())
  }
}

function normalizeRegistryEntry(
  entry: FluxusRegistryEntryInput,
  kind: FluxusRegistryEntry['kind']
): FluxusRegistryEntry {
  return {
    ...entry,
    capturedFunctionRefs: entry.capturedFunctionRefs ?? {},
    capturedConstantRefs: entry.capturedConstantRefs ?? {},
    params: entry.params ?? [],
    kind,
  }
}
