<script setup lang="ts">
import { computed, onMounted, onActivated, onDeactivated, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { Button } from '@/components/ui/button'
import { usePermissions } from '@/features/auth/composables/usePermissions'
import { canSuggest, fetchIdentityEvidence, fetchMetadataHealth, fetchMetadataSuggestions, metadataIssues, type IdentityEvidence, type MetadataHealthRow, type MetadataIssue, type Suggestions } from '@/features/tools/api/ai-tools'

const { t } = useI18n()
const { hasPermission } = usePermissions()
const canEdit = computed(() => hasPermission('library_edit_metadata'))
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
function clearDetails() {
  detailGeneration++
  selectedBook.value = null
  evidence.value = null
  suggestions.value = null
  detailBusy.value = false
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

onMounted(() => void loadMetadata())
onActivated(() => void loadMetadata())
onDeactivated(clearDetails)
onUnmounted(clearDetails)
</script>

<template>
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
          <RouterLink :to="{ name: 'tools-chapter-health', query: { bookId: row.bookId } }" class="text-sm underline">{{ t('tools.ai.chapterAssist') }}</RouterLink>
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
</template>
