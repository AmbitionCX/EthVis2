<script setup lang="ts">
import { computed } from 'vue'
import { color, number, type Bin } from '../data'
const props = defineProps<{ bins: Bin[]; selected: number | null; size: number }>()
const emit = defineEmits<{ choose: [epoch: number] }>()
const columns = 10
const tabStop = computed(() => props.selected ?? props.bins[0]?.start)
function keyboard(event: KeyboardEvent, index: number) {
  const moves: Record<string, number> = {
    ArrowRight: 1,
    ArrowLeft: -1,
    ArrowDown: columns,
    ArrowUp: -columns,
  }
  if (!(event.key in moves)) return
  event.preventDefault()
  const next = props.bins[Math.min(props.bins.length - 1, Math.max(0, index + moves[event.key]))]
  document.getElementById('epoch-cell-' + next.start)?.focus()
}
function label(b: Bin) {
  return (
    'Epoch ' +
    number(b.start) +
    ' · ' +
    b.blocks +
    ' blocks · ' +
    (b.covered - b.blocks) +
    ' empty slots · ' +
    (props.size - b.covered) +
    ' uncovered slots'
  )
}
</script>
<template>
  <div class="matrix" role="group" aria-label="Epoch heatmap">
    <button
      v-for="(b, i) in bins"
      :id="'epoch-cell-' + b.start"
      :key="b.start"
      class="tile epoch-cell"
      :class="{ unknown: !b.covered }"
      :style="{ backgroundColor: color(b) }"
      :aria-pressed="b.start === selected"
      :aria-label="label(b)"
      :title="label(b)"
      :tabindex="b.start === tabStop ? 0 : -1"
      @click="emit('choose', b.start)"
      @keydown="keyboard($event, i)"
    />
  </div>
</template>
