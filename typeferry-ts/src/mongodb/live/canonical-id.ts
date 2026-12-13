import { EJSON } from '../../ejson'
import type { MongoLiveId } from './client-types'

/**
 * Creates a stable type-tagged EJSON identity key for MongoDB live documents.
 */
export function canonicalId(id: MongoLiveId): string {
  return EJSON.stringify(id, { canonical: true })
}
