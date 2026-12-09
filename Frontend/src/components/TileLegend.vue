<script setup lang="ts">
defineProps<{ colors: string[]; labels: string[] }>()
</script>
<template>
  <div class="tile-legend" aria-label="Empty slot rate color scale">
    <div class="scale-strip"><i v-for="c in colors" :key="c" :style="{ background: c }" /></div>
    <div class="scale-labels">
      <span
        v-for="(label, i) in labels"
        :key="i"
        :style="{ bottom: labels.length === 1 ? '50%' : (i / colors.length) * 100 + '%' }"
        >{{ label }}</span
      >
    </div>
  </div>
</template>
