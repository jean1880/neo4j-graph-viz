<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch, type HTMLAttributes } from 'vue'
import { cn } from '@nuvek/ui'
import { configureGraphApi, type GraphApiConfig } from '../api'
import { useGraph } from '../composables/useGraph'
import GraphCanvas from './GraphCanvas.vue'
import HudPanel from './HudPanel.vue'
import NodeDetail from './NodeDetail.vue'
import ViewModeToggle from './ViewModeToggle.vue'

defineOptions({ inheritAttrs: false })

const props = defineProps<GraphApiConfig & { class?: HTMLAttributes['class'] }>()

function applyConfig() {
  if (
    props.baseUrl !== undefined ||
    props.getToken !== undefined ||
    props.onAuthError !== undefined
  ) {
    configureGraphApi({
      baseUrl: props.baseUrl,
      getToken: props.getToken,
      onAuthError: props.onAuthError,
    })
  }
}

applyConfig()
watch(() => [props.baseUrl, props.getToken, props.onAuthError] as const, applyConfig)

const { load, endWait, clearSelection, hoveredNode } = useGraph()

const rootEl = ref<HTMLElement | null>(null)
const tipX = ref(0)
const tipY = ref(0)

let pointerX = 0
let pointerY = 0
let tipFrame = 0

function publishTip() {
  tipFrame = 0
  const rect = rootEl.value?.getBoundingClientRect()
  tipX.value = pointerX - (rect?.left ?? 0) + 14
  tipY.value = pointerY - (rect?.top ?? 0) + 14
}

function onMouseMove(e: MouseEvent) {
  pointerX = e.clientX
  pointerY = e.clientY
  if (!tipFrame) tipFrame = requestAnimationFrame(publishTip)
}

function onKeydown(e: KeyboardEvent) {
  if (!e.defaultPrevented && e.key === 'Escape') clearSelection()
}

onMounted(() => {
  void load()
  window.addEventListener('mousemove', onMouseMove)
  window.addEventListener('keydown', onKeydown)
})
onBeforeUnmount(() => {
  endWait()
  if (tipFrame) cancelAnimationFrame(tipFrame)
  window.removeEventListener('mousemove', onMouseMove)
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <div
    ref="rootEl"
    :class="cn('graph-viewer relative h-full w-full overflow-hidden bg-bg text-fg', props.class)"
  >
    <GraphCanvas />
    <HudPanel />
    <ViewModeToggle />
    <NodeDetail />

    <div
      v-if="hoveredNode"
      class="pointer-events-none absolute z-20 max-w-65 rounded-sm border border-border-strong bg-bg-code px-2.25 py-1.25 text-sm text-fg"
      :style="{ left: `${tipX}px`, top: `${tipY}px` }"
    >
      <b>{{ hoveredNode.name }}</b
      ><br /><span class="text-fg-muted">{{ hoveredNode.label }} · deg {{ hoveredNode.deg }}</span>
    </div>

    <div class="absolute right-4 bottom-3 z-10 text-sm text-fg-dim">
      scroll = zoom · drag = pan · click = pin · right-click = fit · esc = clear
    </div>
  </div>
</template>
