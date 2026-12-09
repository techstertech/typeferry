import { afterAll, beforeEach } from 'typeferry/test'

import { getMessageStore, resetMessageStore } from '@/server/data/message-store'

process.env['CLIENT_ORIGIN'] = 'http://localhost:8000'
process.env['LOG_LEVEL'] = 'error'
process.env['NODE_ENV'] = 'test'
process.env['PORT'] = '8002'
process.env['SAMPLE_AUTH_TOKEN'] = 'test-auth-token-value'

beforeEach(async (): Promise<void> => {
  await getMessageStore().clear()
})

afterAll((): void => {
  resetMessageStore()
})
