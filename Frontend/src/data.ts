import { scaleThreshold } from 'd3'
export type Bin = { start: number; blocks: number; covered: number; first?: number; last?: number }
export type Network = { network: string; slotsPerEpoch: number; runCount: number; version: string }
export type Slot = {
  slot: number
  status: 'block' | 'empty' | 'unknown'
  root: string | null
  proposer: string | null
}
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
export type Arc = { from: number; to: number; count: number; records: Vote[] }
export type Detail = { epoch: number; slots: Slot[]; arcs: Arc[] }
export const number = (n: number) => n.toLocaleString('en-US')
export const palette = ['#a4cdea', '#7da7c7', '#587791', '#374f69', '#192a43']
const shade = scaleThreshold<number, string>().domain([0.000001, 0.01, 0.03, 0.06]).range(palette)
export const rate = (b: Bin) => (b.covered ? (b.covered - b.blocks) / b.covered : null)
export const color = (b: Bin) => (b.covered ? shade(rate(b)!) : '#eef0ef')
export const percent = (b: Bin) => (b.covered ? ((rate(b) ?? 0) * 100).toFixed(2) + '%' : '—')
export const short = (s: string) => s.slice(0, 8) + '…' + s.slice(-5)
export const networkName = (id: string) =>
  id === '0x4b363db94e286120d76eb905340fdd4e54bfe9f06bf33ff6cf5ad27f511bfe95'
    ? 'Ethereum Mainnet'
    : short(id)
export async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  const r = await fetch('/api/v1/' + path, { signal })
  if (!r.ok) {
    const info = await r.json().catch(() => ({}))
    throw Error(info.message || 'Could not reach the analysis service (HTTP ' + r.status + ').')
  }
  return r.json()
}
