<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { extent, scaleQuantize } from 'd3'
import { ElButton, ElSelect, ElOption } from 'element-plus'
import EpochMatrix from './components/EpochMatrix.vue'
import TileLegend from './components/TileLegend.vue'
import SlotArcs from './components/SlotArcs.vue'
import {
  read,
  rate,
  number,
  percent,
  networkName,
  palette,
  type Bin,
  type Network,
  type Detail,
} from './data'

const networks = ref<Network[]>([]),
  network = ref('')
const groups = ref<Bin[]>([]),
  epochs = ref<Bin[]>([]),
  detail = ref<Detail | null>(null)
const group = ref<number | null>(null),
  epoch = ref<number | null>(null),
  error = ref(''),
  loading = ref('')
const meta = computed(() => networks.value.find((n) => n.network === network.value))
const size = computed(() => meta.value?.slotsPerEpoch ?? 32)
const scope = computed(
  () => '?' + new URLSearchParams({ network: network.value, version: meta.value?.version ?? '' }),
)
const groupSize = ref(0)
const groupColumns = computed(() => Math.min(6, Math.ceil(Math.sqrt(groups.value.length))))
const groupRows = computed(() => {
  if (!groups.value.length) return []
  const origin = groups.value[0].start
  const span = groupColumns.value * groupSize.value
  const rows = new Map<number, Bin[]>()
  for (const bin of groups.value) {
    const start = origin + Math.floor((bin.start - origin) / span) * span
    const row = rows.get(start)
    if (row) row.push(bin)
    else rows.set(start, [bin])
  }
  return Array.from(rows, ([start, bins]) => ({ start, bins }))
})
const limits = computed(() => extent(groups.value, (b) => rate(b) ?? 0) as [number, number])
const groupShade = computed(() => scaleQuantize<string>().domain(limits.value).range(palette))
function groupColor(b: Bin) {
  return limits.value[0] === limits.value[1] ? palette[0] : groupShade.value(rate(b) ?? 0)
}
const groupStops = computed(() => {
  const [lo, hi] = limits.value
  return (lo === hi ? [lo] : [lo, ...groupShade.value.thresholds(), hi]).map(
    (v) => (100 * v).toFixed(2) + '%',
  )
})
let controller: AbortController
function begin(stage: string) {
  controller?.abort()
  controller = new AbortController()
  error.value = ''
  loading.value = stage
  return controller.signal
}
function failure(err: unknown, signal: AbortSignal) {
  if (!signal.aborted) {
    error.value = err instanceof Error ? err.message : 'Could not load data.'
    loading.value = ''
  }
}
async function load() {
  const signal = begin('networks')
  groups.value = []
  epochs.value = []
  detail.value = null
  group.value = null
  epoch.value = null
  try {
    const data = await read<{ networks: Network[] }>('networks', signal)
    if (signal.aborted) return
    networks.value = data.networks
    const next = data.networks.find((n) => n.network === network.value) ?? data.networks[0]
    if (next) await chooseNetwork(next.network)
    else {
      network.value = ''
      loading.value = ''
    }
  } catch (err) {
    failure(err, signal)
  }
}
async function chooseNetwork(id: string) {
  const signal = begin('block overview')
  network.value = id
  groups.value = []
  epochs.value = []
  detail.value = null
  group.value = null
  epoch.value = null
  try {
    const data = await read<{ groupSize: number; bins: Bin[] }>('overview' + scope.value, signal)
    if (signal.aborted) return
    groupSize.value = data.groupSize
    groups.value = data.bins
    if (data.bins.length) await chooseGroup(data.bins[0].start)
    else loading.value = ''
  } catch (err) {
    failure(err, signal)
  }
}
async function chooseGroup(start: number) {
  const signal = begin('epochs')
  group.value = start
  epochs.value = []
  epoch.value = null
  detail.value = null
  try {
    const data = await read<{ epochs: Bin[] }>('groups/' + start + scope.value, signal)
    if (signal.aborted) return
    epochs.value = data.epochs
    loading.value = ''
  } catch (err) {
    failure(err, signal)
  }
}
async function chooseEpoch(id: number) {
  const signal = begin('slots')
  epoch.value = id
  detail.value = null
  try {
    const data = await read<Detail>('epochs/' + id + scope.value, signal)
    if (!signal.aborted) {
      detail.value = data
      loading.value = ''
    }
  } catch (err) {
    failure(err, signal)
  }
}
onMounted(load)
onUnmounted(() => controller?.abort())
</script>
<template>
  <header class="bar">
    <h1>
      EthVis
      <svg class="brand-mark" viewBox="0 0 33 36" aria-hidden="true">
        <path fill="#25496b" d="M16.5 0 3 20l13.5-6z" />
        <path fill="#639dc7" d="m16.5 0 13.5 20-13.5-6z" />
        <path fill="#39769f" d="m3 22 13.5 14V17z" />
        <path fill="#a4cdea" d="m30 22-13.5 14V17z" />
      </svg>
    </h1>
    <span
      v-if="networks.length === 1"
      class="network-dot"
      role="img"
      :aria-label="networkName(networks[0].network)"
      :title="networkName(networks[0].network)"
    ></span>
    <div v-else-if="networks.length > 1" class="network">
      <label
        >Network
        <el-select :model-value="network" aria-label="Network" @change="chooseNetwork" size="small">
          <el-option
            v-for="n in networks"
            :key="n.network"
            :label="networkName(n.network)"
            :value="n.network"
          />
        </el-select>
      </label>
    </div>
  </header>
  <main>
    <div v-if="error" class="message error" role="alert">
      {{ error }} <el-button size="small" @click="load">Reload</el-button>
    </div>
    <div v-if="!error && !groups.length" class="message" role="status">
      {{ loading ? 'Loading ' + loading + '…' : 'No verified slots available.' }}
    </div>
    <template v-if="groups.length">
      <div class="analysis-row">
        <section class="overview">
          <div class="section-heading">
            <h2>Block Overview</h2>
            <p>Empty slot rate by {{ groupSize }}-epoch interval</p>
          </div>
          <div class="heatmap-body">
            <div
              class="overview-plot"
              :style="{ '--columns': groupColumns }"
            >
              <span class="axis-unit">Epoch</span>
              <div class="column-axis" aria-label="Epoch offset from row start">
                <span v-for="col in groupColumns" :key="col">+{{ (col - 1) * groupSize }}</span>
              </div>
              <template v-for="row in groupRows" :key="row.start">
                <span class="row-tick">{{ number(row.start) }}</span>
                <div class="group-tiles">
                  <button
                    v-for="b in row.bins"
                    :key="b.start"
                    class="tile group-tile"
                    :aria-pressed="group === b.start"
                    :title="'Epochs ' + number(b.start) + '–' + number(b.start + groupSize - 1) + ' · ' + percent(b) + ' empty'"
                    :aria-label="'Epochs ' + b.start + ' to ' + (b.start + groupSize - 1)"
                    :style="{
                      backgroundColor: groupColor(b),
                      gridColumn: (b.start - row.start) / groupSize + 1,
                    }"
                    @click="chooseGroup(b.start)"
                  />
                </div>
              </template>
            </div>
            <TileLegend
              :colors="limits[0] === limits[1] ? palette.slice(0, 1) : palette"
              :labels="groupStops"
            />
          </div>
          <p v-if="group !== null" class="selected-range" aria-live="polite">
            Selected: Epoch {{ number(group) }}–{{ number(group + groupSize - 1) }}
          </p>
        </section>
        <section class="epochs">
          <div class="section-heading">
            <h2>Epoch View</h2>
            <p>Empty slot rate by epoch</p>
          </div>
          <div v-if="epochs.length" class="heatmap-body">
            <EpochMatrix :bins="epochs" :size="size" :selected="epoch" @choose="chooseEpoch" />
            <TileLegend :colors="palette" :labels="['0%', '>0%', '1%', '3%', '6%']" />
          </div>
          <div v-else class="message">
            {{ loading === 'epochs' ? 'Loading epochs…' : 'Select an interval.' }}
          </div>
          <div class="matrix-key">
            <span><i class="selected-key" />Selected</span
            ><span><i class="unknown-key" />No coverage</span>
          </div>
        </section>
      </div>
      <section class="detail">
        <div class="section-heading">
          <h2>Slot View</h2>
          <p v-if="epoch !== null">Epoch {{ number(epoch) }}</p>
        </div>
        <SlotArcs v-if="detail" :detail="detail" :key="detail.epoch" />
        <div v-else class="message chart-wait">
          {{ loading === 'slots' ? 'Loading slots…' : 'Select an epoch to view its slots.' }}
        </div>
      </section>
    </template>
  </main>
</template>
