import test from 'node:test'
import assert from 'node:assert/strict'
import { connect, loadConfig } from '../src/database.ts'
import { buildApp } from '../src/app.ts'

test('真实数据库：已核验网络 → 100-epoch 区间 → 有覆盖的 epoch，与 slot / 弧线明细对账', async (t) => {
  const db = connect(loadConfig())
  t.after(db.close)
  const app = buildApp(db.store)
  t.after(() => app.close())
  async function read(path: string) {
    const response = await app.inject({ url: '/api/v1/' + path })
    assert.equal(response.statusCode, 200, response.body)
    return response.json()
  }
  const { networks } = await read('networks')
  assert.ok(networks.length, '真实库验收需要至少一个 verified 的 schema v3 批次')
  const { network, version, slotsPerEpoch } = networks[0]
  const scope = '?' + new URLSearchParams({ network, version })
  const { bins } = await read('overview' + scope)
  assert.ok(bins.length)
  const group = bins.find((b) => b.blocks > 0)
  assert.ok(group)
  const { epochs } = await read('groups/' + group.start + scope)
  assert.equal(epochs.length, 100)
  for (const key of ['blocks', 'covered'])
    assert.equal(
      epochs.reduce((n, e) => n + e[key], 0),
      group[key],
    )
  const sample =
    epochs.find((e) => e.covered === slotsPerEpoch && e.blocks > 0) ?? epochs.find((e) => e.blocks > 0)
  const { slots, arcs } = await read('epochs/' + sample.start + scope)
  assert.equal(slots.length, slotsPerEpoch)
  assert.equal(slots.filter((s) => s.status === 'block').length, sample.blocks)
  assert.equal(slots.filter((s) => s.status !== 'unknown').length, sample.covered)
  for (const slot of slots.filter((s) => s.status === 'block')) assert.match(slot.proposer, /^\d+$/)
  for (const arc of arcs) {
    assert.ok(arc.from < arc.to)
    assert.equal(arc.records.length, arc.count)
    for (const vote of arc.records) assert.equal(slots[arc.to % slotsPerEpoch].root, vote.blockRoot)
  }
})

test('真实 ClickHouse SQL 边界：重采去重、网络和批次隔离、跨区间收录和冲突', async () => {
  // Shadow the published views with query-local fixtures; these tests only send SELECT.
  const { repository, clickhouseQuery } = await import('../src/database.ts')
  const query = clickhouseQuery(loadConfig())
  const fields = 'network String, run_id String, slot UInt64, block_root String'
  const votes =
    fields +
    ',attestation_index UInt64,attestation_slot UInt64,head_root String,source_epoch UInt64,source_root String,target_epoch UInt64,target_root String,participant_count UInt64'
  const body = '{"data":{"message":{"proposer_index":"0"}}}'
  const fixture = `WITH
    slot_coverage_published AS (SELECT * FROM values('${fields}',
      ('net','a',12799,'X'),('net','a',12800,'Y'),('net','b',12800,'Y'),('net','b',12801,''),
      ('other','a',12802,'Z'),('net','excluded',12803,'Q'),('net','conflict',12800,'OTHER'))),
    beacon_blocks_published AS (SELECT * FROM values('${fields},payload String',('net','a',12800,'Y','${body}'))),
    attestation_inclusions_published AS (SELECT * FROM values('${votes}',
      ('net','a',12800,'Y',0,12799,'H',398,'S',399,'T',4),('net','b',12800,'Y',0,12799,'H',398,'S',399,'T',4),
      ('net','a',12800,'Y',1,12799,'H',398,'S',399,'T',5))) `
  const store = repository({} as any, (sql, params) => query(fixture + sql, params))
  const d = { network: 'net', size: 32, runs: ['a', 'b'], version: 'fixture' }
  assert.deepEqual(
    (await store.bins(d)).map((r) => [r.start, r.covered, r.blocks]),
    [
      [300, 1, 1],
      [400, 2, 1],
    ],
  )
  assert.deepEqual(
    (await store.bins(d, 400)).map((r) => [r.start, r.covered, r.blocks]),
    [[400, 2, 1]],
  )
  const [slots, votesFound] = await store.detail(d, 400)
  assert.deepEqual(slots, [
    { slot: 12800, root: 'Y', proposer: '0' },
    { slot: 12801, root: '', proposer: null },
  ])
  assert.deepEqual(
    votesFound.map((v) => [v.sourceSlot, v.index, v.participants]),
    [
      [12799, 0, 4],
      [12799, 1, 5],
    ],
  )
  await assert.rejects(store.bins({ ...d, runs: [...d.runs, 'conflict'] }), /Conflicting slot records/)
})
