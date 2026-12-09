<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { scaleLinear, scaleSqrt } from 'd3'
import { number, short, type Arc, type Detail, type Slot } from '../data'
const props = defineProps<{ detail: Detail }>()
const arc = shallowRef<Arc | null>(null)
const slot = shallowRef<Slot | null>(null)
watch(
  () => props.detail,
  () => {
    arc.value = null
    slot.value = null
  },
)
const first = computed(() => props.detail.slots[0].slot)
const position = computed(() =>
  scaleLinear()
    .domain([first.value, first.value + props.detail.slots.length - 1])
    .range([82, 1054]),
)
const preceding = computed(() =>
  [...new Set(props.detail.arcs.map((a) => a.from).filter((n) => n < first.value))].sort(
    (a, b) => a - b,
  ),
)
const inspected = computed(() => arc.value?.records ?? [])
const status = { block: 'Block proposed', empty: 'Empty slot', unknown: 'No coverage' }
function chooseArc(a: Arc) {
  arc.value = arc.value === a ? null : a
  slot.value = null
}
function chooseSlot(s: Slot) {
  slot.value = slot.value === s ? null : s
  arc.value = null
}
const hoverArc = shallowRef<Arc | null>(null)
const hoverSlot = ref<number | null>(null)
const activeArc = computed(() => hoverArc.value ?? arc.value)
const activeSlot = computed(() => hoverSlot.value ?? slot.value?.slot)
const stats = computed(() => {
  const bySlot = new Map(
    props.detail.slots.map((s) => [s.slot, { participants: 0, current: 0, earlier: 0 }]),
  )
  for (const a of props.detail.arcs) {
    const row = bySlot.get(a.to)
    if (!row) continue
    if (a.from < first.value) row.earlier += a.count
    else row.current += a.count
    for (const v of a.records) row.participants += v.participants
  }
  return props.detail.slots.map((s) => ({ ...s, ...bySlot.get(s.slot)! }))
})
const radius = computed(() =>
  scaleSqrt()
    .domain([0, Math.max(1, ...stats.value.map((s) => s.participants))])
    .range([0, 8]),
)
const maxDots = computed(() => Math.max(0, ...stats.value.map((s) => s.current + s.earlier)))
const dotColumns = 5
const baseline = 220
const plotHeight = computed(() => baseline + 44 + Math.ceil(maxDots.value / dotColumns) * 4)
function xFor(s: number) {
  if (s >= first.value) return position.value(s)
  return 8 + (51 * (preceding.value.indexOf(s) + 1)) / (preceding.value.length + 1)
}
function path(a: Arc) {
  const from = xFor(a.from),
    to = xFor(a.to)
  const rx = (to - from) / 2
  return (
    'M ' +
    from +
    ' ' +
    baseline +
    ' A ' +
    rx +
    ' ' +
    Math.min(205, rx / 1.7) +
    ' 0 0 1 ' +
    to +
    ' ' +
    baseline
  )
}
function emphasized(a: Arc) {
  if (hoverArc.value) return a === hoverArc.value
  if (hoverSlot.value !== null) return a.from === hoverSlot.value || a.to === hoverSlot.value
  if (activeArc.value) return activeArc.value === a
  return a.from === activeSlot.value || a.to === activeSlot.value
}
</script>
<template>
  <div class="arc-scroll">
    <svg :viewBox="'0 0 1080 ' + plotHeight" class="arcs" aria-label="Attestation inclusions by slot">
      <g class="earlier-slots" v-if="preceding.length">
        <circle v-for="n in preceding" :key="n" :cx="xFor(n)" :cy="baseline" r="2.6">
          <title>Earlier attestation slot {{ n }}</title>
        </circle>
        <text x="34" :y="baseline + 22" text-anchor="middle">Earlier</text>
      </g>
      <g
        v-for="a in detail.arcs"
        :key="a.from + '-' + a.to"
        class="arc-target"
        tabindex="0"
        role="button"
        :class="{
          highlighted: emphasized(a),
          dimmed: !emphasized(a) && (activeArc || activeSlot !== undefined),
        }"
        :aria-label="a.from + ' → ' + a.to + ', ' + a.count + ' inclusions'"
        :aria-pressed="arc === a"
        @mouseenter="hoverArc = a"
        @mouseleave="hoverArc = null"
        @focus="hoverArc = a"
        @blur="hoverArc = null"
        @click="chooseArc(a)"
        @keydown.enter.prevent="chooseArc(a)"
        @keydown.space.prevent="chooseArc(a)"
      >
        <path class="flow" :d="path(a)" :stroke-width="Math.min(6, 0.7 + Math.sqrt(a.count) * 0.7)" />
        <path class="hit" :d="path(a)" />
        <title>{{ number(a.from) }} → {{ number(a.to) }} · {{ a.count }} inclusions</title>
      </g>
      <g
        v-for="(s, i) in stats"
        :key="s.slot"
        :transform="'translate(' + position(s.slot) + ',' + baseline + ')'"
        class="cell"
        :class="{
          marked: s.slot === activeSlot || s.slot === activeArc?.from || s.slot === activeArc?.to,
        }"
        tabindex="0"
        role="button"
        :aria-pressed="slot?.slot === s.slot"
        :aria-label="
          'Slot ' + s.slot + ', ' + status[s.status] + ', ' + s.participants + ' participant inclusions'
        "
        @mouseenter="hoverSlot = s.slot"
        @mouseleave="hoverSlot = null"
        @focus="hoverSlot = s.slot"
        @blur="hoverSlot = null"
        @click="chooseSlot(detail.slots[i])"
        @keydown.enter.prevent="chooseSlot(detail.slots[i])"
        @keydown.space.prevent="chooseSlot(detail.slots[i])"
      >
        <rect
          class="node-hit"
          x="-14"
          y="-9"
          width="28"
          :height="40 + 4 * Math.ceil((s.current + s.earlier) / dotColumns)"
        />
        <circle class="node" :class="s.status" :r="Math.max(2.2, radius(s.participants))" />
        <rect class="slot-label" x="-14" y="13" width="28" height="14" />
        <text class="slot-id" y="23" text-anchor="middle">{{ i }}</text>
        <circle
          v-for="n in s.current + s.earlier"
          :key="n"
          :cx="-8 + ((n - 1) % dotColumns) * 4"
          :cy="33 + Math.floor((n - 1) / dotColumns) * 4"
          r="1.65"
          :class="n <= s.current ? 'current-dot' : 'earlier-dot'"
        />
        <title>
          Slot {{ number(s.slot) }} · {{ status[s.status] }} · {{ number(s.participants) }} participant
          inclusions · {{ s.current }} same-epoch and {{ s.earlier }} earlier-epoch aggregates
        </title>
      </g>
    </svg>
  </div>
  <div class="arc-legend">
    <span
      ><svg width="34" height="14" aria-hidden="true">
        <circle cx="3" cy="8" r="2" />
        <circle cx="12" cy="8" r="4" />
        <circle cx="25" cy="7" r="6" /></svg
      >Participant inclusions</span
    >
    <span>1 dot = 1 aggregate</span><span><i class="current-dot" />Same-epoch vote</span
    ><span><i class="earlier-dot" />Earlier-epoch vote</span>
    <span class="slot-range">Slots {{ number(first) }}–{{ number(detail.slots.at(-1)!.slot) }}</span>
  </div>
  <div v-if="slot" class="inspect">
    <strong>Slot {{ number(slot.slot) }} · {{ status[slot.status] }}</strong
    ><span v-if="slot.proposer">Proposer #{{ slot.proposer }}</span
    ><code v-if="slot.root">{{ slot.root }}</code>
  </div>
  <div v-if="arc" class="inspect">
    <strong>Slot {{ number(arc.from) }} → {{ number(arc.to) }}</strong
    ><span>Inclusion delay {{ arc.to - arc.from }} slots</span>
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            <th>Aggregate index</th>
            <th>Head</th>
            <th>Source checkpoint</th>
            <th>Target checkpoint</th>
            <th>Participants</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="v in inspected" :key="v.blockRoot + v.index">
            <td>#{{ v.index }}</td>
            <td :title="v.head">{{ short(v.head) }}</td>
            <td :title="v.sourceRoot">{{ v.sourceEpoch }} · {{ short(v.sourceRoot) }}</td>
            <td :title="v.targetRoot">{{ v.targetEpoch }} · {{ short(v.targetRoot) }}</td>
            <td>{{ v.participants }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
