import Fastify from 'fastify'
import { datasets, epochMatrix, epochDetail, ExplorerError, GROUP_SIZE } from './model.ts'
import type { repository } from './database.ts'

type Selection = { network: string; version?: string }
const selectionSchema = {
  type: 'object',
  required: ['network'],
  properties: {
    network: { type: 'string', minLength: 1, maxLength: 100 },
    version: { type: 'string', maxLength: 64 },
  },
}
const integerPath = {
  type: 'object',
  properties: { id: { type: 'string', pattern: '^(0|[1-9][0-9]{0,11})$' } },
  required: ['id'],
}
export function buildApp(store: ReturnType<typeof repository>, logger = false) {
  const app = Fastify({ logger })
  async function select(query: Selection) {
    const selected = datasets(await store.runs()).find((d) => d.network === query.network)
    if (!selected) throw new ExplorerError(404, 'No verified runs are available for this network.')
    if (query.version && query.version !== selected.version)
      throw new ExplorerError(409, 'The dataset has changed. Reload to view the updated range.')
    return selected
  }
  app.setErrorHandler((error, req, reply) => {
    if (error instanceof ExplorerError) return reply.code(error.status).send({ message: error.message })
    if (error instanceof Error && 'validation' in error && error.validation)
      return reply.code(400).send({ message: 'Invalid network, range, or epoch.' })
    req.log.error(
      { cause: error instanceof Error ? ('code' in error ? error.code : error.name) : 'unknown' },
      'Explorer database request failed',
    )
    return reply.code(503).send({ message: 'Database query failed. Check the collector database connection and schema v3 views.' })
  })
  app.get('/api/v1/networks', async () => ({
    networks: datasets(await store.runs()).map((d) => ({
      network: d.network,
      slotsPerEpoch: d.size,
      runCount: d.runs.length,
      version: d.version,
    })),
  }))
  app.get<{ Querystring: Selection }>(
    '/api/v1/overview',
    { schema: { querystring: selectionSchema } },
    async (req) => {
      const d = await select(req.query)
      return { version: d.version, groupSize: GROUP_SIZE, bins: await store.bins(d) }
    },
  )
  const schema = { querystring: selectionSchema, params: integerPath }
  app.get<{ Querystring: Selection; Params: { id: string } }>(
    '/api/v1/groups/:id',
    { schema },
    async (req) => {
      const start = Number(req.params.id)
      if (start % GROUP_SIZE !== 0) throw new ExplorerError(400, `Range starts must be multiples of ${GROUP_SIZE} epochs.`)
      const d = await select(req.query)
      return { start, epochs: epochMatrix(start, await store.bins(d, start)) }
    },
  )
  app.get<{ Querystring: Selection; Params: { id: string } }>(
    '/api/v1/epochs/:id',
    { schema },
    async (req) => {
      const d = await select(req.query)
      const epoch = Number(req.params.id)
      const [slots, votes] = await store.detail(d, epoch)
      return epochDetail(epoch, d.size, slots, votes)
    },
  )
  return app
}
