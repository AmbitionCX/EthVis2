import pg from 'pg'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  ExplorerError,
  GROUP_SIZE,
  type Dataset,
  type Bin,
  type SlotRow,
  type Vote,
  type Run,
} from './model.ts'

export function loadConfig() {
  const path =
    process.env.ETHVIS_ENV_FILE || fileURLToPath(new URL('../../DataCollector/.env', import.meta.url))
  if (existsSync(path) || process.env.ETHVIS_ENV_FILE) process.loadEnvFile(path)
  if (!process.env.POSTGRESQL_API || !process.env.CLICKHOUSE_API)
    throw Error('请配置 POSTGRESQL_API 和 CLICKHOUSE_API')
  return {
    postgres: process.env.POSTGRESQL_API,
    clickhouse: process.env.CLICKHOUSE_API,
    database: process.env.CLICKHOUSE_DATABASE || 'ethvis',
    user: process.env.CLICKHOUSE_USER || 'default',
    password: process.env.CLICKHOUSE_PASSWORD || '',
  }
}

type Config = ReturnType<typeof loadConfig>
export function clickhouseQuery(config: Config, request = fetch) {
  const base = new URL(config.clickhouse)
  const user = base.username ? decodeURIComponent(base.username) : config.user
  const password = base.password ? decodeURIComponent(base.password) : config.password
  base.username = base.password = ''
  return async <Row>(sql: string, params: Record<string, string | number>): Promise<Row[]> => {
    const url = new URL(base)
    url.searchParams.set('database', config.database)
    url.searchParams.set('readonly', '1')
    url.searchParams.set('max_execution_time', '30')
    url.searchParams.set('wait_end_of_query', '1')
    for (const [key, value] of Object.entries(params))
      url.searchParams.set('param_' + key, String(value))
    const res = await request(url, {
      method: 'POST',
      headers: { 'X-ClickHouse-User': user, 'X-ClickHouse-Key': password },
      body: sql + ' FORMAT JSON',
      signal: AbortSignal.timeout(35000),
      redirect: 'error',
    })
    if (!res.ok) {
      await res.body?.cancel()
      throw Error('ClickHouse 查询失败 (HTTP ' + res.status + ')')
    }
    return (await res.json()).data
  }
}

export const catalogSQL = `
  SELECT id, manifest_hash AS hash, manifest->>'network' AS network,
         (manifest->>'slots_per_epoch')::integer AS size
  FROM ethvis_runs
  WHERE status='verified' AND manifest->>'version'='3'
    AND manifest->>'profile' IN ('blocks', 'blocks_votes')
  ORDER BY network, id`

// The collector publishes by task/attempt. A second verified run may cover the same chain facts.
const scope = `network={network:String} AND run_id IN
  (SELECT arrayJoin(JSONExtract({runs:String}, 'Array(String)')))`
const window = 'slot >= {lo:UInt64} AND slot < {hi:UInt64}'
function bind(dataset: Dataset) {
  return { network: dataset.network, runs: JSON.stringify(dataset.runs) }
}
type DbCount = number | string
type BinResult = {
  start: DbCount
  covered: DbCount
  blocks: DbCount
  first: DbCount
  last: DbCount
  conflicts: DbCount
}
type SlotResult = { slot: DbCount; root: string; proposer: string | null; conflicts: DbCount }
type VoteResult = {
  slot: DbCount
  block_root: string
  attestation_index: DbCount
  attestation_slot: DbCount
  head_root: string
  source_epoch: DbCount
  source_root: string
  target_epoch: DbCount
  target_root: string
  participant_count: DbCount
}
function assertCanonical(rows: { conflicts: string | number }[]) {
  if (rows.some((r) => Number(r.conflicts) > 1))
    throw new ExplorerError(409, 'Conflicting slot records in overlapping runs. Check the source data.')
}

export function repository(pool: Pick<pg.Pool, 'query'>, query: ReturnType<typeof clickhouseQuery>) {
  return {
    async runs(): Promise<Run[]> {
      return (await pool.query(catalogSQL)).rows
    },
    async bins(d: Dataset, groupStart?: number): Promise<Bin[]> {
      const width = groupStart === undefined ? GROUP_SIZE : 1
      const params = {
        ...bind(d),
        size: d.size,
        width,
        lo: (groupStart ?? 0) * d.size,
        hi: ((groupStart ?? 0) + GROUP_SIZE) * d.size,
      }
      const rows = await query<BinResult>(
        `
        SELECT intDiv(slot, {size:UInt64} * {width:UInt64}) * {width:UInt64} AS start,
          count() AS covered, countIf(root != '') AS blocks, min(slot) AS first, max(slot) AS last,
          max(variants) AS conflicts
        FROM (SELECT slot, any(block_root) AS root, uniqExact(block_root) AS variants
          FROM slot_coverage_published WHERE ${scope} ${groupStart === undefined ? '' : 'AND ' + window} GROUP BY slot)
        GROUP BY start ORDER BY start`,
        params,
      )
      assertCanonical(rows)
      return rows.map((r) => ({
        start: Number(r.start),
        covered: Number(r.covered),
        blocks: Number(r.blocks),
        first: Number(r.first),
        last: Number(r.last),
      }))
    },
    async detail(d: Dataset, epoch: number): Promise<[SlotRow[], Vote[]]> {
      const params = { ...bind(d), lo: epoch * d.size, hi: (epoch + 1) * d.size }
      const [slots, votes] = await Promise.all([
        query<SlotResult>(
          `SELECT c.slot AS slot, c.root AS root, c.variants AS conflicts, b.proposer AS proposer
          FROM (SELECT slot, any(block_root) AS root, uniqExact(block_root) AS variants FROM slot_coverage_published
            WHERE ${scope} AND ${window} GROUP BY slot) c
          LEFT JOIN (SELECT slot, block_root, any(JSONExtractString(payload, 'data', 'message', 'proposer_index')) AS proposer
            FROM beacon_blocks_published WHERE ${scope} AND ${window} GROUP BY slot, block_root) b
          ON c.slot=b.slot AND c.root=b.block_root ORDER BY c.slot`,
          params,
        ),
        query<VoteResult>(
          `SELECT DISTINCT slot, block_root, attestation_index, attestation_slot, head_root, source_epoch, source_root,
          target_epoch, target_root, participant_count FROM attestation_inclusions_published
          WHERE ${scope} AND ${window} ORDER BY slot, attestation_slot, attestation_index`,
          params,
        ),
      ])
      assertCanonical(slots)
      return [
        slots.map((r) => ({ slot: Number(r.slot), root: r.root, proposer: r.proposer || null })),
        votes.map((r) => ({
          sourceSlot: Number(r.attestation_slot),
          inclusionSlot: Number(r.slot),
          blockRoot: r.block_root,
          index: Number(r.attestation_index),
          head: r.head_root,
          sourceEpoch: Number(r.source_epoch),
          sourceRoot: r.source_root,
          targetEpoch: Number(r.target_epoch),
          targetRoot: r.target_root,
          participants: Number(r.participant_count),
        })),
      ]
    },
  }
}

export function connect(config: Config) {
  const pool = new pg.Pool({
    connectionString: config.postgres,
    max: 4,
    connectionTimeoutMillis: 5000,
    statement_timeout: 15000,
  })
  pool.on('error', () => console.error('PostgreSQL 空闲连接断开'))
  return { store: repository(pool, clickhouseQuery(config)), close: () => pool.end() }
}
