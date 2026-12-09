import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildApp } from '../src/app.ts'
import { datasets, type Bin, type SlotRow, type Vote } from '../src/model.ts'
import { clickhouseQuery, repository } from '../src/database.ts'

const runs = [
  { id: 'a', hash: 'hash-a', network: 'chain', size: 32 },
  { id: 'b', hash: 'hash-b', network: 'chain', size: 32 },
]
const dataset = datasets(runs)[0]
const boundary = 100 * 32
const sample: Bin = { start: 100, first: boundary, last: boundary + 1, blocks: 1, covered: 2 }
const slots: SlotRow[] = [
  { slot: boundary, root: 'root', proposer: '0' },
  { slot: boundary + 1, root: '', proposer: null },
]
const vote: Vote = {
  sourceSlot: boundary - 1,
  inclusionSlot: boundary,
  blockRoot: 'root',
  index: 0,
  head: 'h',
  sourceEpoch: 98,
  sourceRoot: 's',
  targetEpoch: 99,
  targetRoot: 't',
  participants: 5,
}
function fixture() {
  return {
    runs: async () => runs,
    bins: async () => [sample],
    detail: async (): Promise<[SlotRow[], Vote[]]> => [slots, [vote, { ...vote, index: 1 }]],
  }
}

test('路由按 100 对齐并保留矩阵边界、未采 epoch 和跨 epoch 的多次收录', async (t) => {
  const app = buildApp(fixture())
  t.after(() => app.close())
  const scope = '?network=chain&version=' + dataset.version
  const get = async (path: string) => (await app.inject({ url: '/api/v1/' + path })).json()
  assert.equal((await get('networks')).networks[0].runCount, 2)
  const overview = await get('overview' + scope)
  assert.equal(overview.groupSize, 100)
  assert.deepEqual(overview.bins, [sample])
  const { epochs } = await get('groups/100' + scope)
  assert.equal(epochs.length, 100)
  assert.deepEqual(epochs[0], { start: 100, covered: 2, blocks: 1 })
  assert.deepEqual(epochs.at(-1), { start: 199, covered: 0, blocks: 0 })
  const detail = await get('epochs/100' + scope)
  assert.equal(detail.slots.length, 32)
  assert.equal(detail.slots.at(-1).slot, boundary + 31)
  assert.deepEqual(
    detail.slots.slice(0, 3).map((s) => s.status),
    ['block', 'empty', 'unknown'],
  )
  assert.equal(detail.slots[0].proposer, '0')
  assert.equal(detail.arcs.length, 1)
  assert.equal(detail.arcs[0].from, boundary - 1)
  assert.equal(detail.arcs[0].count, 2)
  assert.deepEqual(
    detail.arcs[0].records.map((v) => v.index),
    [0, 1],
  )
})

test('未知网络、过期范围、无效参数、空批次和数据库故障有不同响应', async (t) => {
  const store = fixture()
  const app = buildApp(store)
  t.after(() => app.close())
  for (const [path, code] of [
    ['groups/1?network=chain', 400],
    ['epochs/-1?network=chain', 400],
    ['overview', 400],
    ['overview?network=other', 404],
    ['overview?network=chain&version=old', 409],
  ] as const) {
    assert.equal((await app.inject({ url: '/api/v1/' + path })).statusCode, code)
  }
  store.runs = async () => []
  assert.deepEqual((await app.inject({ url: '/api/v1/networks' })).json(), { networks: [] })
  store.runs = async () => {
    throw Error('secret connection details')
  }
  const failed = await app.inject({ url: '/api/v1/networks' })
  assert.equal(failed.statusCode, 503)
  assert.doesNotMatch(failed.body, /secret/)
})

test('目录版本包含所有 run，拒绝同网络的冲突 epoch 参数', () => {
  assert.notEqual(datasets(runs.slice(0, 1))[0].version, dataset.version)
  assert.throws(() => datasets([runs[0], { ...runs[1], size: 16 }]), /epoch parameters/)
})

test('ClickHouse HTTP 以独立参数传值；只读查询，凭据只走 header', async () => {
  const config = {
    postgres: '',
    clickhouse: 'http://test:pw@127.0.0.1:8123',
    database: 'fixture',
    user: '',
    password: '',
  }
  const query = clickhouseQuery(config, async (input, init) => {
    const url = new URL(String(input))
    assert.equal(url.username, '')
    assert.equal(url.searchParams.get('readonly'), '1')
    assert.equal(url.searchParams.get('database'), 'fixture')
    assert.equal(url.searchParams.get('param_network'), "test'net")
    assert.equal(new Headers(init?.headers).get('X-ClickHouse-Key'), 'pw')
    assert.equal(init?.body, 'SELECT {network:String} FORMAT JSON')
    return Response.json({ data: [{ n: '1' }] })
  })
  assert.deepEqual(await query('SELECT {network:String}', { network: "test'net" }), [{ n: '1' }])
  const failed = clickhouseQuery(config, async () => new Response('secret', { status: 500 }))
  await assert.rejects(failed('SELECT 1', {}), /查询失败 \(HTTP 500\)/)
})

test('仓储查询限定网络、核验批次及半开 slot 范围，冲突覆盖会阻止展示', async () => {
  const db = repository({ query: async () => ({ rows: runs }) } as any, async (sql, params) => {
    assert.equal(params.network, 'chain')
    assert.deepEqual(JSON.parse(String(params.runs)), ['a', 'b'])
    assert.equal(params.lo, boundary)
    assert.equal(params.hi, 2 * boundary)
    assert.match(sql, /slot_coverage_published/)
    return [{ conflicts: 2 }]
  })
  await assert.rejects(db.bins(dataset, 100), /Conflicting slot records/)
})
