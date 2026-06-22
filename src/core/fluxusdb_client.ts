import type { HydratedDocument, Model } from 'mongoose'

type FluxusCollection<T extends Record<string, any>> = Model<T> & {
  insertOne(data: Partial<Omit<T, '_id'>>): Promise<HydratedDocument<T>>
}

export type FluxusDb<T extends Record<string, any>> = {
  [K in keyof T]: FluxusCollection<T[K]>
}

