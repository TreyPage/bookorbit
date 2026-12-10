<script setup lang="ts">
import { computed, onMounted, onActivated, onDeactivated, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'
import { Button } from '@/components/ui/button'
import { usePermissions } from '@/features/auth/composables/usePermissions'
import { canSuggest, fetchIdentityEvidence, fetchMetadataHealth, fetchMetadataSuggestions, type IdentityEvidence, type MetadataHealthRow, type MetadataIssue, type Suggestions } from '@/features/tools/api/ai-tools'

const { t } = useI18n()
const { hasPermission } = usePermissions()
const canEdit = computed(() => hasPermission('library_edit_metadata'))
const issue = ref<MetadataIssue | 'all' | 'priority'>('priority')
const priorityIssues: MetadataIssue[] = ['identityConflict', 'missingTitle', 'missingAuthor', 'staleVerification']
const optionalIssues: MetadataIssue[] = ['missingDescription', 'missingSeriesPosition']
const page = ref(1)
const total = ref(0)
const rows = ref<MetadataHealthRow[]>([])
const listBusy = ref(false)
const metadataError = ref(false)
const selectedBook = ref<number | null>(null)
const suggestionFileId = ref<number | null>(null)
const evidence = ref<IdentityEvidence[] | null>(null)
const suggestions = ref<Suggestions | null>(null)
const detailBusy = ref(false)
let detailGeneration = 0
function clearDetails() {
  detailGeneration++
  selectedBook.value = null
  evidence.value = null
  suggestions.value = null
  suggestionFileId.value = null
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
  if (selectedBook.value === id) { clearDetails(); return }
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
  suggestionFileId.value = fileId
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
      <p class="text-sm text-muted-foreground">Review catalog identity problems first. Descriptions and series positions are optional improvements; standalone books do not need a series.</p>
      <div class="flex flex-wrap items-center gap-2">
        <label class="text-sm"
          >{{ t('tools.ai.issue') }}
          <select
            v-model="issue"
            :disabled="listBusy"
            class="rounded border border-input bg-background p-2"
            @change="resetMetadataPage"
          >
            <option value="priority">Priority issues</option>
            <option value="all">All checks, including optional improvements</option>
            <optgroup label="Priority issues">
              <option v-for="key in priorityIssues" :key="key" :value="key">{{ t('tools.ai.' + key) }}</option>
            </optgroup>
            <optgroup label="Optional improvements">
              <option v-for="key in optionalIssues" :key="key" :value="key">{{ t('tools.ai.' + key) }}</option>
            </optgroup>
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
            priorityIssues
              .filter((key) => row[key])
              .map((key) => t('tools.ai.' + key))
              .join(' · ')
          }}
        </p>
        <p v-if="optionalIssues.some(key => row[key])" class="text-xs text-muted-foreground">Optional: {{ optionalIssues.filter(key => row[key]).map(key => t('tools.ai.' + key)).join(' · ') }}</p>
        <div class="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" :disabled="detailBusy || listBusy" @click="openEvidence(row.bookId)">{{
            selectedBook === row.bookId ? 'Hide identity evidence' : 'Inspect identity evidence'
          }}</Button>
          <RouterLink :to="{ name: 'book-detail', params: { bookId: row.bookId } }" class="text-sm underline">Open book to edit metadata</RouterLink>
        </div>
        <div v-if="selectedBook === row.bookId" class="space-y-2 rounded bg-muted/40 p-3 text-sm">
          <p><strong>Catalog identity:</strong> {{ row.title || 'Missing title' }} — {{ row.authors.join(', ') || 'Missing author' }}</p>
          <p class="text-xs text-muted-foreground">Detected identity comes from previous content verification, not an independent metadata provider lookup.</p>
          <p v-if="detailBusy">{{ t('tools.ai.loading') }}</p>
          <p v-if="evidence?.length === 0">{{ t('tools.ai.noEvidence') }}</p>
          <div v-for="entry in evidence" :key="entry.fileId" class="border-b border-border pb-2">
            <p>
              {{ entry.format }} · {{ entry.status }} ·
              {{ entry.stale ? t('tools.ai.staleVerification') : entry.confidence === null ? 'Confidence unavailable' : Math.round(entry.confidence * 100) + '%' }}
            </p>
            <p><strong>Detected:</strong> {{ entry.detectedTitle || 'Unknown title' }} — {{ entry.detectedAuthor || 'Unknown author' }}</p>
            <p v-if="entry.explanation" class="text-xs">{{ entry.explanation }}</p>
            <p v-if="entry.reviewStatus" class="text-xs">Review decision: {{ entry.reviewStatus }}</p>
            <details v-if="entry.evidence?.length" class="text-xs"><summary>Source evidence</summary><div v-for="(source, index) in entry.evidence" :key="index" class="mt-2"><strong>{{ source.label }}</strong><p class="whitespace-pre-wrap break-words">{{ source.text }}</p></div></details>
            <p v-if="!canSuggest(entry)" class="text-xs text-muted-foreground">Lookup requires current, sufficiently confident title and author evidence without a conflicting review decision. Reverify from the book page if needed.</p>
            <Button size="sm" variant="outline" :disabled="detailBusy || !canSuggest(entry)" @click="findSuggestions(entry.fileId)">{{
              'Search catalog and metadata providers'
            }}</Button>
          </div>
          <div v-if="suggestions" class="space-y-2">
            <p>Suggestions for file {{ suggestionFileId }}. Nothing is changed automatically; compare these candidates before editing the book.</p>
            <p v-if="!suggestions.localMatches.length && !suggestions.providerCandidates.length && !suggestions.seriesSuggestions.length">No candidates found.</p>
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
        <span>{{ t('tools.ai.page', { page }) }} · {{ total }} books</span>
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
