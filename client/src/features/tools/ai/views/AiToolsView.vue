<script setup lang="ts">
import { computed, onActivated, onDeactivated, onUnmounted, ref } from 'vue'
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { Button } from '@/components/ui/button'
import { usePermissions } from '@/features/auth/composables/usePermissions'
import {
  controlVerification,
  fetchProviderHealth,
  fetchVerificationQueue,
  fetchVerificationSchedule,
  type ProviderHealth,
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
let timer: ReturnType<typeof setInterval> | undefined
let active = false
let polling = false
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
function stop() {
  active = false
  if (timer) clearInterval(timer)
  timer = undefined
}
onActivated(() => {
  active = true
  void pollQueue()
  timer = setInterval(() => void pollQueue(), 5000)
})
onDeactivated(stop)
onUnmounted(stop)
</script>

<template>
  <div class="flex h-full min-h-0 flex-col gap-4 overflow-y-auto">
    <header>
      <h1 class="text-lg font-semibold">{{ t('tools.libraryIntegrity.contentVerification.title') }}</h1>
      <p class="text-sm text-muted-foreground">{{ t('tools.libraryIntegrity.contentVerification.description') }}</p>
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
    <RouterLink v-if="hasPermission('library_delete_books')" :to="{ name: 'tools-library-integrity' }" class="text-sm underline">{{ t('common.back') }}</RouterLink>
    <ContentVerificationPanel v-if="canReview" :can-edit="canEdit" :can-correct="canCorrect" :can-start="false" :can-monitor="false" />


  </div>
</template>
