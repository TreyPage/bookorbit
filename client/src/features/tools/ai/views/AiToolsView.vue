<script setup lang="ts">
import { computed, onActivated, onDeactivated, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { Button } from '@/components/ui/button'
import { usePermissions } from '@/features/auth/composables/usePermissions'
import {
  canSuggest,
  controlVerification,
  fetchIdentityEvidence,
  fetchMetadataHealth,
  fetchMetadataSuggestions,
  fetchProviderHealth,
  fetchVerificationQueue,
  fetchVerificationSchedule,
  metadataIssues,
  parseChapterPoints,
  previewChapters,
  type ChapterCandidate,
  type IdentityEvidence,
  type MetadataHealthRow,
  type MetadataIssue,
  type ProviderHealth,
  type Suggestions,
  type VerificationAction,
  type VerificationQueue,
  type VerificationSchedule,
} from '@/features/tools/api/ai-tools'
import ContentVerificationPanel from '../../library-integrity/components/ContentVerificationPanel.vue'

const { t } = useI18n()
const { hasPermission } = usePermissions()
const canEdit = computed(() => hasPermission('library_edit_metadata'))
const canControl = computed(() => hasPermission('manage_libraries'))
const canMonitor = computed(() => canControl.value || hasPermission('manage_app_settings'))
const canReview = computed(() => hasPermission('library_download'))
const canCorrect = computed(() => canEdit.value && hasPermission('library_delete_books'))
const queue = ref<VerificationQueue | null>(null)
const providers = ref<{ ai: ProviderHealth; transcription: ProviderHealth } | null>(null)
const schedule = ref<VerificationSchedule | null>(null)
const queueError = ref(false)
const queueBusy = ref(false)
const diagnosticsBusy = ref(false)
const showReview = ref(false)
let timer: ReturnType<typeof setInterval> | undefined
let active = false
let polling = false
const issue = ref<MetadataIssue | 'all'>('all')
const page = ref(1)
const total = ref(0)
const rows = ref<MetadataHealthRow[]>([])
const listBusy = ref(false)
const metadataError = ref(false)
const selectedBook = ref<number | null>(null)
const evidence = ref<IdentityEvidence[] | null>(null)
const suggestions = ref<Suggestions | null>(null)
const detailBusy = ref(false)
let detailGeneration = 0
const bookId = ref<number | null>(null)
const points = ref('0')
const discover = ref(false)
const chapterBusy = ref(false)
const chapterError = ref('')
const chapterResults = ref<ChapterCandidate[] | null>(null)
const chapterResultBookId = ref<number | null>(null)
let chapterAbort: AbortController | undefined

async function pollQueue() {
  if (!active || !canMonitor.value || polling || queueBusy.value) return
  polling = true
  try {
    queue.value = await fetchVerificationQueue()
    queueError.value = false
  } catch {
    queueError.value = true
  } finally {
    polling = false
  }
}
async function diagnostics() {
  diagnosticsBusy.value = true
  try {
    const [health, settings] = await Promise.all([fetchProviderHealth(), fetchVerificationSchedule()])
    providers.value = health
    schedule.value = settings
  } catch {
    queueError.value = true
  } finally {
    diagnosticsBusy.value = false
  }
}
function providerLabel(provider: ProviderHealth) {
  return t(
    'tools.ai.' + (!provider.configured ? 'notConfigured' : provider.healthy === null ? 'unknown' : provider.healthy ? 'healthy' : 'unhealthy'),
  )
}
async function action(next: VerificationAction) {
  if (next === 'cancel' && !window.confirm(t('tools.ai.confirmControl', { action: t('tools.ai.cancel') }))) return
  queueBusy.value = true
  try {
    await controlVerification(next)
    queueError.value = false
  } catch {
    queueError.value = true
  } finally {
    queueBusy.value = false
    await pollQueue()
  }
}
function clearDetails() {
  detailGeneration++
  selectedBook.value = null
  evidence.value = null
  suggestions.value = null
  detailBusy.value = false
}
function selectChapterBook(id: number) {
  bookId.value = id
  chapterResults.value = null
}

function changeMetadataPage(delta: number) {
  page.value += delta
  void loadMetadata()
}

function resetMetadataPage() {
  page.value = 1
  void loadMetadata()
}

async function loadMetadata() {
  if (!canEdit.value || listBusy.value) return
  clearDetails()
  listBusy.value = true
  metadataError.value = false
  try {
    const result = await fetchMetadataHealth(page.value, issue.value)
    rows.value = result.items
    total.value = result.total
  } catch {
    metadataError.value = true
    rows.value = []
  } finally {
    listBusy.value = false
  }
}
async function openEvidence(id: number) {
  clearDetails()
  const generation = detailGeneration
  selectedBook.value = id
  detailBusy.value = true
  metadataError.value = false
  try {
    const result = await fetchIdentityEvidence(id)
    if (generation === detailGeneration) evidence.value = result
  } catch {
    if (generation === detailGeneration) metadataError.value = true
  } finally {
    if (generation === detailGeneration) detailBusy.value = false
  }
}
async function findSuggestions(fileId: number) {
  if (selectedBook.value === null) return
  const generation = detailGeneration
  detailBusy.value = true
  suggestions.value = null
  metadataError.value = false
  try {
    const result = await fetchMetadataSuggestions(selectedBook.value, fileId)
    if (generation === detailGeneration) suggestions.value = result
  } catch {
    if (generation === detailGeneration) metadataError.value = true
  } finally {
    if (generation === detailGeneration) detailBusy.value = false
  }
}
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
function stop() {
  active = false
  if (timer) clearInterval(timer)
  timer = undefined
  chapterAbort?.abort()
  chapterBusy.value = false
  showReview.value = false
}
onActivated(() => {
  active = true
  void pollQueue()
  void loadMetadata()
  timer = setInterval(() => void pollQueue(), 5000)
})
onDeactivated(stop)
onUnmounted(stop)
</script>

<template>
  <div class="flex h-full min-h-0 flex-col gap-4 overflow-y-auto">
    <header>
      <h1 class="text-lg font-semibold">{{ t('tools.ai.title') }}</h1>
      <p class="text-sm text-muted-foreground">{{ t('tools.ai.description') }}</p>
    </header>
    <p v-if="!canMonitor && !canEdit && !canReview" role="alert">{{ t('tools.ai.accessDenied') }}</p>
    <section v-if="canMonitor" class="space-y-3 rounded-lg border border-border bg-card p-4">
      <h2 class="font-semibold">{{ t('tools.ai.queue') }}</h2>
      <p v-if="queueError" role="alert" class="text-sm text-destructive">{{ t('tools.ai.error') }}</p>
      <template v-if="queue">
        <p>{{ queue.paused ? t('tools.ai.paused') : t('tools.ai.verificationState', { status: queue.status }) }}</p>
        <p class="text-sm">
          {{ t('tools.ai.counts', { processed: queue.processed, queued: queue.queued, processing: queue.processing, pending: queue.pending }) }}
        </p>
        <progress class="w-full" :max="Math.max(1, queue.total)" :value="queue.processed" />
        <p v-if="queue.lastError" class="text-sm text-destructive">{{ queue.lastError }}</p>
        <div v-if="canControl" class="flex flex-wrap gap-2">
          <Button size="sm" :disabled="queueBusy || queue.status !== 'idle' || queue.paused" @click="action('run')">{{ t('tools.ai.run') }}</Button>
          <Button size="sm" variant="outline" :disabled="queueBusy" @click="action(queue.paused ? 'resume' : 'pause')">{{
            t(queue.paused ? 'tools.ai.resume' : 'tools.ai.pause')
          }}</Button>
          <Button size="sm" variant="outline" :disabled="queueBusy || !queue.errors" @click="action('retry')">{{ t('tools.ai.retry') }}</Button>
          <Button size="sm" variant="outline" :disabled="queueBusy || !queue.queued" @click="action('cancel')">{{ t('tools.ai.cancel') }}</Button>
        </div>
      </template>
      <p v-else>{{ t('tools.ai.notReady') }}</p>
      <Button size="sm" variant="outline" :disabled="diagnosticsBusy" @click="diagnostics">{{ t('tools.ai.providers') }}</Button>
      <div v-if="providers" class="text-sm">
        <p>{{ t('tools.ai.aiProvider') }}: {{ providerLabel(providers.ai) }}</p>
        <p>{{ t('tools.ai.transcription') }}: {{ providerLabel(providers.transcription) }}</p>
      </div>
      <p v-if="schedule" class="text-sm">
        {{
          schedule.enabled
            ? t('tools.ai.schedule', { start: schedule.startTime, end: schedule.endTime, batch: schedule.batchSize })
            : t('tools.ai.scheduleOff')
        }}
      </p>
    </section>
    <Button v-if="canReview" variant="outline" @click="showReview = !showReview">{{ t('tools.ai.review') }}</Button>
    <ContentVerificationPanel v-if="canReview && showReview" :can-edit="canEdit" :can-correct="canCorrect" :can-start="false" :can-monitor="false" />
    <section v-if="canEdit" class="space-y-3 rounded-lg border border-border bg-card p-4">
      <h2 class="font-semibold">{{ t('tools.ai.metadata') }}</h2>
      <div class="flex flex-wrap items-center gap-2">
        <label class="text-sm"
          >{{ t('tools.ai.issue') }}
          <select
            v-model="issue"
            :disabled="listBusy"
            class="rounded border border-input bg-background p-2"
            @change="resetMetadataPage"
          >
            <option value="all">{{ t('tools.ai.all') }}</option>
            <option v-for="key in metadataIssues" :key="key" :value="key">{{ t('tools.ai.' + key) }}</option>
          </select>
        </label>
        <Button size="sm" variant="outline" :disabled="listBusy" @click="loadMetadata">{{ t('tools.ai.refresh') }}</Button>
      </div>
      <p v-if="metadataError" role="alert" class="text-destructive">{{ t('tools.ai.error') }}</p>
      <p v-if="listBusy">{{ t('tools.ai.loading') }}</p>
      <p v-else-if="!rows.length">{{ t('tools.ai.metadataEmpty') }}</p>
      <article v-for="row in rows" :key="row.bookId" class="space-y-2 border-t border-border pt-3">
        <RouterLink :to="{ name: 'book-detail', params: { bookId: row.bookId } }" class="font-medium underline">{{
          row.title || t('tools.ai.noTitle')
        }}</RouterLink>
        <p class="text-xs text-muted-foreground">{{ row.authors.join(', ') }}</p>
        <p class="text-xs">
          {{
            metadataIssues
              .filter((key) => row[key])
              .map((key) => t('tools.ai.' + key))
              .join(' · ')
          }}
        </p>
        <div class="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" :disabled="detailBusy || listBusy" @click="openEvidence(row.bookId)">{{
            t('tools.ai.evidence')
          }}</Button>
          <Button
            size="sm"
            variant="outline"
            :disabled="chapterBusy"
            @click="selectChapterBook(row.bookId)"
            >{{ t('tools.ai.chapterAssist') }}</Button
          >
        </div>
        <div v-if="selectedBook === row.bookId" class="space-y-2 rounded bg-muted/40 p-3 text-sm">
          <p v-if="detailBusy">{{ t('tools.ai.loading') }}</p>
          <p v-if="evidence?.length === 0">{{ t('tools.ai.noEvidence') }}</p>
          <div v-for="entry in evidence" :key="entry.fileId" class="border-b border-border pb-2">
            <p>
              {{ entry.format }} · {{ entry.status }} ·
              {{ entry.stale ? t('tools.ai.staleVerification') : Math.round((entry.confidence ?? 0) * 100) + '%' }}
            </p>
            <p>{{ entry.detectedTitle }} — {{ entry.detectedAuthor }}</p>
            <Button size="sm" variant="outline" :disabled="detailBusy || !canSuggest(entry)" @click="findSuggestions(entry.fileId)">{{
              t('tools.ai.suggestions')
            }}</Button>
          </div>
          <div v-if="suggestions" class="space-y-2">
            <p>{{ t('tools.ai.reviewOnly') }}</p>
            <h3 class="font-semibold">{{ t('tools.ai.localMatches') }}</h3>
            <p v-for="match in suggestions.localMatches" :key="match.bookId">
              <RouterLink class="underline" :to="{ name: 'book-detail', params: { bookId: match.bookId } }">{{ match.title }}</RouterLink> ·
              {{ match.authors.join(', ') }}
            </p>
            <h3 class="font-semibold">{{ t('tools.ai.providerCandidates') }}</h3>
            <p v-for="candidate in suggestions.providerCandidates" :key="candidate.provider + ':' + candidate.providerId">
              {{ candidate.title }} — {{ candidate.authors?.join(', ') }} · {{ candidate.provider }}
            </p>
            <h3 class="font-semibold">{{ t('tools.ai.seriesSuggestions') }}</h3>
            <p v-for="series in suggestions.seriesSuggestions" :key="series.name + ':' + series.position">
              {{ series.name }} · {{ series.position }} · {{ series.providers.join(', ') }}
            </p>
          </div>
        </div>
      </article>
      <div class="flex items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          :disabled="page <= 1 || listBusy"
          @click="changeMetadataPage(-1)"
          >{{ t('tools.ai.previous') }}</Button
        >
        <span>{{ t('tools.ai.page', { page }) }}</span>
        <Button
          size="sm"
          variant="outline"
          :disabled="page * 20 >= total || listBusy"
          @click="changeMetadataPage(1)"
          >{{ t('tools.ai.next') }}</Button
        >
      </div>
    </section>
    <section v-if="canEdit" class="space-y-3 rounded-lg border border-border bg-card p-4">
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
  </div>
</template>
