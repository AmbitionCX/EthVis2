import { createHash } from 'node:crypto'

export const GROUP_SIZE = 100
export type Run = { id: string; network: string; size: number; hash: string }
export type Dataset = { network: string; size: number; runs: string[]; version: string }
export type Bin = { start: number; covered: number; blocks: number; first: number; last: number }
export type SlotRow = { slot: number; root: string; proposer: string | null }
export type Vote = {
  sourceSlot: number
  inclusionSlot: number
  blockRoot: string
  index: number
  head: string
  sourceEpoch: number
  sourceRoot: string
  targetEpoch: number
  targetRoot: string
  participants: number
}

export class ExplorerError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export function datasets(rows: Run[]): Dataset[] {
  const groups = Map.groupBy(rows, (row) => row.network)
  return Array.from(groups, ([network, group]) => {
    const size = group[0].size
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > 1024 ||
      group.some((row) => row.size !== size)
    ) {
      throw new ExplorerError(409, 'Verified runs contain inconsistent or invalid epoch parameters.')
    }
    const version = createHash('sha256')
      .update(JSON.stringify(group.map((r) => [r.id, r.hash])))
      .digest('hex')
      .slice(0, 20)
    return { network, size, runs: group.map((r) => r.id), version }
  })
}

export function epochMatrix(start: number, bins: Bin[]) {
  const byStart = new Map(bins.map((bin) => [bin.start, bin]))
  return Array.from({ length: GROUP_SIZE }, (_, offset) => {
    const epoch = start + offset
    const bin = byStart.get(epoch)
    return { start: epoch, covered: bin?.covered ?? 0, blocks: bin?.blocks ?? 0 }
  })
}

export function epochDetail(epoch: number, size: number, rows: SlotRow[], votes: Vote[]) {
  const bySlot = new Map(rows.map((row) => [row.slot, row]))
  const slots = Array.from({ length: size }, (_, i) => {
    const slot = epoch * size + i
    const row = bySlot.get(slot)
    return {
      slot,
      status: !row ? 'unknown' : row.root ? 'block' : 'empty',
      root: row?.root || null,
      proposer: row?.proposer ?? null,
    }
  })
  const arcs = Array.from(
    Map.groupBy(votes, (v) => v.sourceSlot + '/' + v.inclusionSlot).values(),
    (records) => ({
      from: records[0].sourceSlot,
      to: records[0].inclusionSlot,
      count: records.length,
      records,
    }),
  )
  return { epoch, slots, arcs }
}
