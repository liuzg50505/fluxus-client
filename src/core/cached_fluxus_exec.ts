
export interface FluxusExecLike<FluxusEnvContext> {
  fluxusExec<T>(
    fn: (ctx: FluxusEnvContext) => Promise<T>,
    _capturedVars?: Record<string, any>
  ): Promise<T>

  __fluxusExec__<T>(
    functionId: string,
    capturedVars: Record<string, any>
  ): Promise<T>

  fluxusTask<T>(
    fn: (ctx: FluxusEnvContext) => Promise<T>,
    _capturedVars?: Record<string, any>
  ): Promise<string>

  __fluxusTask__(
    functionId: string,
    capturedVars?: Record<string, any>
  ): Promise<string>

  fluxusFunc<TArgs extends any[], TResult>(
    fn: (ctx: FluxusEnvContext, ...args: TArgs) => TResult | Promise<TResult>
  ): (...args: TArgs) => Promise<Awaited<TResult>>

  __fluxusFunc__<TArgs extends any[], TResult>(
    functionId: string
  ): (...args: TArgs) => Promise<Awaited<TResult>>

  fluxusConstant<T>(value: T): T

  __fluxusConstant__<T>(value: T): T
}

export interface CachedFluxusExecOptions {
  defaultTtlSeconds?: number
  defaultVersion?: string
  cacheEnabled?: boolean
  namespace?: string
  store?: FluxusExecCacheStore
  clock?: () => number
}

export interface CachedFluxusExecState {
  ttlSeconds?: number
  version?: string
  namespace?: string
  scope?: string
}

export interface CacheEntry<T = any> {
  cacheKey: string
  value: T
  createdAt: number
  expiresAt: number
  ttlSeconds: number
  version: string
  namespace: string
  scope: string
}

export interface FluxusExecCacheStore {
  get<T = any>(cacheKey: string): Promise<CacheEntry<T> | null>
  set<T = any>(entry: CacheEntry<T>): Promise<void>
  delete(cacheKey: string): Promise<void>
  clearExpired(expiredBefore: number): Promise<number>
  clearByPrefix(prefix: string): Promise<number>
}

function cloneValue<T>(value: T): T {
  const structuredCloneFn = (globalThis as any).structuredClone
  if (typeof structuredCloneFn === 'function') {
    try {
      return structuredCloneFn(value)
    } catch {
      return value
    }
  }

  return value
}

function isPlainObject(value: unknown): value is Record<string, any> {
  if (value === null || typeof value !== 'object') {
    return false
  }

  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function normalizeCacheValue(value: any, seen = new WeakMap<object, true>()): any {
  if (value === null) return null

  const valueType = typeof value
  if (
    valueType === 'string' ||
    valueType === 'number' ||
    valueType === 'boolean'
  ) {
    return value
  }

  if (valueType === 'bigint') {
    return { __type: 'bigint', value: value.toString() }
  }

  if (valueType === 'undefined') {
    return { __type: 'undefined' }
  }

  if (valueType === 'symbol' || valueType === 'function') {
    throw new Error('Unsupported cache key value type')
  }

  if (value instanceof Date) {
    return { __type: 'date', value: value.toISOString() }
  }

  if (value instanceof RegExp) {
    return {
      __type: 'regexp',
      value: value.source,
      flags: value.flags
    }
  }

  if (value instanceof Map) {
    if (seen.has(value)) {
      throw new Error('Circular reference detected')
    }
    seen.set(value, true)

    const entries = Array.from(value.entries()).map(([key, entryValue]) => [
      normalizeCacheValue(key, seen),
      normalizeCacheValue(entryValue, seen)
    ])
    entries.sort((a, b) => JSON.stringify(a[0]).localeCompare(JSON.stringify(b[0])))
    return { __type: 'map', value: entries }
  }

  if (value instanceof Set) {
    if (seen.has(value)) {
      throw new Error('Circular reference detected')
    }
    seen.set(value, true)

    const items = Array.from(value.values()).map(item => normalizeCacheValue(item, seen))
    items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
    return { __type: 'set', value: items }
  }

  if (ArrayBuffer.isView(value)) {
    return {
      __type: value.constructor?.name || 'TypedArray',
      value: Array.from(value as any)
    }
  }

  if (value instanceof ArrayBuffer) {
    return {
      __type: 'ArrayBuffer',
      value: Array.from(new Uint8Array(value))
    }
  }

  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error('Circular reference detected')
    }
    seen.set(value, true)
    return value.map(item => normalizeCacheValue(item, seen))
  }

  if (isPlainObject(value)) {
    if (seen.has(value)) {
      throw new Error('Circular reference detected')
    }
    seen.set(value, true)

    const normalized: Record<string, any> = {}
    for (const key of Object.keys(value).sort()) {
      normalized[key] = normalizeCacheValue(value[key], seen)
    }
    return normalized
  }

  throw new Error(`Unsupported cache key value: ${Object.prototype.toString.call(value)}`)
}

function stableStringify(value: any): string {
  return JSON.stringify(normalizeCacheValue(value))
}

function normalizeSeconds(value: number | undefined, fallback: number): number {
  const next = Number.isFinite(Number(value)) ? Math.floor(Number(value)) : fallback
  return Math.max(0, next)
}

function normalizeText(value: string | undefined, fallback: string): string {
  const text = String(value ?? fallback).trim()
  return text || fallback
}

function buildCacheKey(parts: {
  namespace: string
  version: string
  ttlSeconds: number
  functionId: string
  scope: string
  capturedVars: Record<string, any>
}): string {
  const partsList = [
    parts.namespace,
    parts.version,
    `ttl:${parts.ttlSeconds}`,
    parts.functionId,
  ]

  if (parts.scope.trim()) {
    partsList.push(parts.scope.trim())
  }

  partsList.push(stableStringify(parts.capturedVars))
  return partsList.join('|')
}

class MemoryFluxusExecCacheStore implements FluxusExecCacheStore {
  private entries = new Map<string, CacheEntry>()

  async get<T = any>(cacheKey: string): Promise<CacheEntry<T> | null> {
    const entry = this.entries.get(cacheKey)
    return entry ? cloneValue(entry) : null
  }

  async set<T = any>(entry: CacheEntry<T>): Promise<void> {
    this.entries.set(entry.cacheKey, cloneValue(entry))
  }

  async delete(cacheKey: string): Promise<void> {
    this.entries.delete(cacheKey)
  }

  async clearExpired(expiredBefore: number): Promise<number> {
    let removed = 0
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAt <= expiredBefore) {
        this.entries.delete(key)
        removed += 1
      }
    }
    return removed
  }

  async clearByPrefix(prefix: string): Promise<number> {
    let removed = 0
    for (const [key] of this.entries.entries()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key)
        removed += 1
      }
    }
    return removed
  }
}

class IndexedDbFluxusExecCacheStore implements FluxusExecCacheStore {
  private readonly dbName: string
  private readonly storeName: string
  private dbPromise: Promise<any> | null = null

  constructor(dbName: string = 'fluxus_exec_cache', storeName: string = 'entries') {
    this.dbName = dbName
    this.storeName = storeName
  }

  private getIndexedDb(): any {
    return (globalThis as any).indexedDB ?? null
  }

  private async openDb(): Promise<any> {
    if (this.dbPromise) {
      return this.dbPromise
    }

    const indexedDb = this.getIndexedDb()
    if (!indexedDb) {
      throw new Error('IndexedDB is not available')
    }

    this.dbPromise = new Promise((resolve, reject) => {
      const request = indexedDb.open(this.dbName, 1)

      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(this.storeName)) {
          db.createObjectStore(this.storeName, { keyPath: 'cacheKey' })
        }
      }

      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error || new Error('Failed to open IndexedDB cache store'))
      request.onblocked = () => reject(new Error('IndexedDB cache store open blocked'))
    })

    return this.dbPromise
  }

  private async withStore<T>(mode: 'readonly' | 'readwrite', handler: (store: any) => Promise<T> | T): Promise<T> {
    const db = await this.openDb()
    return await new Promise<T>((resolve, reject) => {
      let transaction: any
      try {
        transaction = db.transaction(this.storeName, mode)
      } catch (error) {
        reject(error)
        return
      }

      const store = transaction.objectStore(this.storeName)
      let handlerResolved = false
      let transactionCompleted = false
      let resultValue: T | undefined

      const tryResolve = () => {
        if (handlerResolved && transactionCompleted) {
          resolve(resultValue as T)
        }
      }

      transaction.oncomplete = () => {
        transactionCompleted = true
        tryResolve()
      }
      transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed'))
      transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'))

      Promise.resolve()
        .then(() => handler(store))
        .then((result) => {
          resultValue = result
          handlerResolved = true
          tryResolve()
        })
        .catch(reject)
    })
  }

  async get<T = any>(cacheKey: string): Promise<CacheEntry<T> | null> {
    return await this.withStore('readonly', (store) => new Promise<CacheEntry<T> | null>((resolve, reject) => {
      const request = store.get(cacheKey)
      request.onsuccess = () => resolve(request.result ? cloneValue(request.result) : null)
      request.onerror = () => reject(request.error || new Error('IndexedDB cache get failed'))
    }))
  }

  async set<T = any>(entry: CacheEntry<T>): Promise<void> {
    await this.withStore('readwrite', (store) => new Promise<void>((resolve, reject) => {
      const request = store.put(cloneValue(entry))
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error || new Error('IndexedDB cache set failed'))
    }))
  }

  async delete(cacheKey: string): Promise<void> {
    await this.withStore('readwrite', (store) => new Promise<void>((resolve, reject) => {
      const request = store.delete(cacheKey)
      request.onsuccess = () => resolve()
      request.onerror = () => reject(request.error || new Error('IndexedDB cache delete failed'))
    }))
  }

  async clearExpired(expiredBefore: number): Promise<number> {
    return await this.withStore('readwrite', (store) => new Promise<number>((resolve, reject) => {
      let removed = 0
      const request = store.openCursor()

      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) {
          resolve(removed)
          return
        }

        const value = cursor.value as CacheEntry
        if (value?.expiresAt <= expiredBefore) {
          cursor.delete()
          removed += 1
        }

        cursor.continue()
      }

      request.onerror = () => reject(request.error || new Error('IndexedDB cache cleanup failed'))
    }))
  }

  async clearByPrefix(prefix: string): Promise<number> {
    return await this.withStore('readwrite', (store) => new Promise<number>((resolve, reject) => {
      let removed = 0
      const request = store.openCursor()

      request.onsuccess = () => {
        const cursor = request.result
        if (!cursor) {
          resolve(removed)
          return
        }

        const key = String(cursor.key || '')
        if (key.startsWith(prefix)) {
          cursor.delete()
          removed += 1
        }

        cursor.continue()
      }

      request.onerror = () => reject(request.error || new Error('IndexedDB cache prefix cleanup failed'))
    }))
  }
}

function createDefaultFluxusExecCacheStore(): FluxusExecCacheStore {
  const indexedDb = (globalThis as any).indexedDB
  if (indexedDb) {
    return new IndexedDbFluxusExecCacheStore()
  }

  return new MemoryFluxusExecCacheStore()
}

export class CachedFluxusExec<FluxusEnvContext> implements FluxusExecLike<FluxusEnvContext> {
  private readonly baseExec: FluxusExecLike<FluxusEnvContext>
  private readonly store: FluxusExecCacheStore
  private readonly defaultTtlSeconds: number
  private readonly defaultVersion: string
  private readonly cacheEnabled: boolean
  private readonly cacheNamespace: string
  private readonly versionValue?: string
  private readonly scopeValue: string
  private readonly clock: () => number
  private readonly ttlSeconds?: number

  constructor(
    baseExec: FluxusExecLike<FluxusEnvContext>,
    options: CachedFluxusExecOptions = {},
    state: CachedFluxusExecState = {}
  ) {
    this.baseExec = baseExec
    this.store = options.store || createDefaultFluxusExecCacheStore()
    this.defaultTtlSeconds = normalizeSeconds(options.defaultTtlSeconds, 0)
    this.defaultVersion = normalizeText(options.defaultVersion, 'v1')
    this.cacheEnabled = options.cacheEnabled !== false
    this.cacheNamespace = normalizeText(state.namespace ?? options.namespace, 'fluxus')
    this.versionValue = state.version
    this.scopeValue = normalizeText(state.scope, '')
    this.clock = options.clock || (() => Date.now())
    this.ttlSeconds = state.ttlSeconds
  }

  private deriveTtlSeconds(): number {
    return normalizeSeconds(this.ttlSeconds, this.defaultTtlSeconds)
  }

  private deriveVersion(): string {
    return normalizeText(this.versionValue, this.defaultVersion)
  }

  private deriveNamespace(): string {
    return this.cacheNamespace
  }

  ttl(ttlSeconds: number): CachedFluxusExec<FluxusEnvContext> {
    return new CachedFluxusExec(this.baseExec, {
      defaultTtlSeconds: this.defaultTtlSeconds,
      defaultVersion: this.defaultVersion,
      cacheEnabled: this.cacheEnabled,
      namespace: this.cacheNamespace,
      store: this.store,
      clock: this.clock
    }, {
      ttlSeconds,
      version: this.versionValue,
      namespace: this.cacheNamespace,
      scope: this.scopeValue
    })
  }

  version(version: string): CachedFluxusExec<FluxusEnvContext> {
    return new CachedFluxusExec(this.baseExec, {
      defaultTtlSeconds: this.defaultTtlSeconds,
      defaultVersion: this.defaultVersion,
      cacheEnabled: this.cacheEnabled,
      namespace: this.cacheNamespace,
      store: this.store,
      clock: this.clock
    }, {
      ttlSeconds: this.ttlSeconds,
      version,
      namespace: this.cacheNamespace,
      scope: this.scopeValue
    })
  }

  namespace(ns: string): CachedFluxusExec<FluxusEnvContext> {
    return new CachedFluxusExec(this.baseExec, {
      defaultTtlSeconds: this.defaultTtlSeconds,
      defaultVersion: this.defaultVersion,
      cacheEnabled: this.cacheEnabled,
      namespace: this.cacheNamespace,
      store: this.store,
      clock: this.clock
    }, {
      ttlSeconds: this.ttlSeconds,
      version: this.versionValue,
      namespace: ns,
      scope: this.scopeValue
    })
  }

  scope(scope: string): CachedFluxusExec<FluxusEnvContext> {
    return new CachedFluxusExec(this.baseExec, {
      defaultTtlSeconds: this.defaultTtlSeconds,
      defaultVersion: this.defaultVersion,
      cacheEnabled: this.cacheEnabled,
      namespace: this.cacheNamespace,
      store: this.store,
      clock: this.clock
    }, {
      ttlSeconds: this.ttlSeconds,
      version: this.versionValue,
      namespace: this.cacheNamespace,
      scope
    })
  }

  async fluxusExec<T>(
    fn: (ctx: FluxusEnvContext) => Promise<T>,
    _capturedVars?: Record<string, any>
  ): Promise<T> {
    return await this.baseExec.fluxusExec(fn, _capturedVars)
  }

  async __fluxusExec__<T>(
    functionId: string,
    capturedVars: Record<string, any>
  ): Promise<T> {
    const ttlSeconds = this.deriveTtlSeconds()
    if (!this.cacheEnabled || ttlSeconds <= 0) {
      return await this.baseExec.__fluxusExec__(functionId, capturedVars)
    }

    const namespace = this.deriveNamespace()
    const version = this.deriveVersion()
    const scope = this.scopeValue.trim()
    const now = this.clock()

    let cacheKey: string
    try {
      cacheKey = buildCacheKey({
        namespace,
        version,
        ttlSeconds,
        functionId,
        scope,
        capturedVars
      })
    } catch {
      return await this.baseExec.__fluxusExec__(functionId, capturedVars)
    }

    try {
      const cached = await this.store.get<T>(cacheKey)
      if (cached && cached.expiresAt > now) {
        return cloneValue(cached.value)
      }

      if (cached) {
        await this.store.delete(cacheKey)
      }
    } catch {
      // Ignore cache read failures and fall back to the network path.
    }

    const result = await this.baseExec.__fluxusExec__(functionId, capturedVars) as T

    try {
      const entry: CacheEntry<T> = {
        cacheKey,
        value: cloneValue(result) as T,
        createdAt: now,
        expiresAt: now + ttlSeconds * 1000,
        ttlSeconds,
        version,
        namespace,
        scope
      }

      await this.store.set(entry)
      await this.store.clearExpired(now)
    } catch {
      // Cache write failures should never block the functional path.
    }

    return result as T
  }

  fluxusTask<TResult = unknown>(
    fn: (ctx: FluxusEnvContext) => Promise<TResult>,
    _capturedVars?: Record<string, any>
  ): Promise<string> {
    return this.baseExec.fluxusTask(fn, _capturedVars)
  }

  __fluxusTask__(functionId: string, capturedVars?: Record<string, any>): any {
    return this.baseExec.__fluxusTask__(functionId, capturedVars ?? {})
  }

  fluxusFunc<TArgs extends any[], TResult>(
    fn: (ctx: FluxusEnvContext, ...args: TArgs) => TResult | Promise<TResult>
  ): (...args: TArgs) => Promise<Awaited<TResult>> {
    return this.baseExec.fluxusFunc(fn)
  }

  __fluxusFunc__<TArgs extends any[], TResult>(
    functionId: string
  ): (...args: TArgs) => Promise<Awaited<TResult>> {
    return this.baseExec.__fluxusFunc__(functionId)
  }

  fluxusConstant<T>(value: T): T {
    return this.baseExec.fluxusConstant(value)
  }

  __fluxusConstant__<T>(value: T): T {
    return this.baseExec.__fluxusConstant__(value)
  }
}

export function createCachedFluxusExec<FluxusEnvContext>(
  baseExec: FluxusExecLike<FluxusEnvContext>,
  options: CachedFluxusExecOptions = {}
): CachedFluxusExec<FluxusEnvContext> {
  return new CachedFluxusExec(baseExec, options)
}

export { createDefaultFluxusExecCacheStore as createDefaultFluxusCacheStore }
