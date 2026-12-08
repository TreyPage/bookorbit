<script setup lang="ts">
import { ref, watch, onDeactivated, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRoute } from 'vue-router'
import { Button } from '@/components/ui/button'
import { parseChapterPoints, previewChapters, type ChapterCandidate } from '@/features/tools/api/ai-tools'
const { t } = useI18n()
const bookId = ref<number | null>(null)
const points = ref('0')
const discover = ref(false)
const chapterBusy = ref(false)
const chapterError = ref('')
const chapterResults = ref<ChapterCandidate[] | null>(null)
const chapterResultBookId = ref<number | null>(null)
let chapterAbort: AbortController | undefined

async function assist() {
  const id = bookId.value
  const offsets = parseChapterPoints(points.value)
  chapterResults.value = null
  if (!id || !Number.isSafeInteger(id) || id < 1 || !offsets?.length) {
    chapterError.value = t('tools.ai.invalidPoints')
    return
  }
  const controller = new AbortController()
  chapterAbort = controller
  chapterBusy.value = true
  chapterError.value = ''
  try {
    const result = await previewChapters(id, offsets, discover.value, controller.signal)
    if (!controller.signal.aborted) {
      chapterResults.value = result.candidates
      chapterResultBookId.value = id
    }
  } catch {
    if (!controller.signal.aborted) chapterError.value = t('tools.ai.error')
  } finally {
    if (chapterAbort === controller) chapterBusy.value = false
  }
}

function stop() { chapterAbort?.abort(); chapterBusy.value = false }
const route = useRoute()
watch(() => route.query.bookId, (value) => {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id < 1 || id === bookId.value) return
  stop()
  bookId.value = id
  chapterResults.value = null
  chapterResultBookId.value = null
  chapterError.value = ''
}, { immediate: true })
onDeactivated(stop)
onUnmounted(stop)
</script>
<template>
    <section class="space-y-3 rounded-lg border border-border bg-card p-4">
      <h2 class="font-semibold">{{ t('tools.ai.chapterAssist') }}</h2>
      <p class="text-sm">{{ t('tools.ai.reviewRequired') }}</p>
      <form class="space-y-2" @submit.prevent="assist">
        <label class="block text-sm"
          >{{ t('tools.ai.bookId') }}
          <input v-model.number="bookId" type="number" min="1" :disabled="chapterBusy" class="rounded border border-input bg-background p-2"
        /></label>
        <label class="block text-sm"
          >{{ t('tools.ai.points') }} <input v-model="points" :disabled="chapterBusy" class="rounded border border-input bg-background p-2"
        /></label>
        <label class="flex items-center gap-2 text-sm"
          ><input v-model="discover" type="checkbox" :disabled="chapterBusy" />{{ t('tools.ai.discover') }}</label
        >
        <Button size="sm" type="submit" :disabled="chapterBusy">{{ t(chapterBusy ? 'tools.ai.loading' : 'tools.ai.preview') }}</Button>
        <Button v-if="chapterBusy" size="sm" variant="outline" type="button" @click="chapterAbort?.abort()">{{ t('common.cancel') }}</Button>
      </form>
      <p v-if="chapterError" role="alert" class="text-destructive">{{ chapterError }}</p>
      <p v-if="chapterResults?.length === 0">{{ t('tools.ai.empty') }}</p>
      <article
        v-for="candidate in chapterResults"
        :key="candidate.pointMs + ':' + candidate.sampleStartMs"
        class="border-t border-border pt-2 text-sm"
      >
        <p>{{ candidate.title || t('tools.ai.noHeading') }}</p>
        <p>{{ t('tools.ai.sample', { start: candidate.sampleStartMs / 1000, end: candidate.sampleEndMs / 1000 }) }}</p>
        <p>{{ candidate.evidence }}</p>
      </article>
      <RouterLink
        v-if="chapterResults && chapterResultBookId"
        :to="{ name: 'book-detail', params: { bookId: chapterResultBookId }, query: { tab: 'chapters' } }"
        class="text-sm underline"
        >{{ t('tools.ai.openBook') }}</RouterLink
      >
    </section>
</template>
