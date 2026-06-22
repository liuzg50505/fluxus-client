import type {
  FluxusConstantRegistryEntry,
  FluxusRegistryEntry,
  FluxusRegistryFileFormat
} from '@fluxus/protocol'
import { createEmptyFluxusRegistryFile } from '@fluxus/protocol'

export function createEmptyRegistryFileFormat(): FluxusRegistryFileFormat {
  return createEmptyFluxusRegistryFile()
}

export function groupRegistryEntries(
  functionEntries: Iterable<[string, FluxusRegistryEntry]>,
  constantEntries: Iterable<[string, FluxusConstantRegistryEntry]>
): FluxusRegistryFileFormat {
  const grouped = createEmptyRegistryFileFormat()

  for (const [functionId, entry] of functionEntries) {
    const bucket = entry.kind === 'task'
      ? grouped.fluxusTask
      : entry.kind === 'func'
        ? grouped.fluxusFunc
        : grouped.fluxusExec
    bucket[functionId] = entry
  }

  for (const [constantKey, entry] of constantEntries) {
    grouped.fluxusConstants[constantKey] = entry
  }

  return grouped
}
