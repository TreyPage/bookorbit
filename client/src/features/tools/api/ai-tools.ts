import type { MetadataCandidate } from '@bookorbit/types'
import { apiJson, jsonBody } from '@/lib/api-json'

const verification = '/api/v1/maintenance/content-verification/background'
const metadata = '/api/v1/maintenance/metadata-health'
const failure = 'tools.ai.error'

export interface VerificationQueue {
  status: string
  paused: boolean
  processed: number
  queued: number
  processing: number
  pending: number
  total: number
  errors: number
  lastError: string | null
}
export interface ProviderHealth {
  configured: boolean
  healthy: boolean | null
  model?: string
}
export interface VerificationSchedule {
  enabled: boolean
  startTime: string
  endTime: string
  batchSize: number
}
export const metadataIssues = [
  'missingTitle',
  'missingAuthor',
  'missingDescription',
  'missingSeriesPosition',
  'identityConflict',
  'staleVerification',
] as const
export type MetadataIssue = (typeof metadataIssues)[number]
export type MetadataHealthRow = { bookId: number; title: string | null; authors: string[] } & Record<MetadataIssue, boolean>
export interface IdentityEvidence {
  fileId: number
  format: string
  status: string
  detectedTitle: string | null
  detectedAuthor: string | null
  confidence: number | null
  reviewStatus: string | null
  explanation?: string | null
  evidence?: { label: string; text: string }[] | null
  stale: boolean
}
export interface Suggestions {
  localMatches: { bookId: number; title: string | null; authors: string[]; similarity: number }[]
  providerCandidates: MetadataCandidate[]
  seriesSuggestions: { name: string; position: string | null; providers: string[] }[]
}
export interface ChapterCandidate {
  pointMs: number
  sampleStartMs: number
  sampleEndMs: number
  title: string | null
  evidence: string | null
  source: string | null
}

export interface VerificationBatchRun {
  startedAt: string
  finishedAt: string
  manual: boolean
  status: 'completed' | 'failed'
}
export const fetchVerificationHistory = () =>
  apiJson<VerificationBatchRun[]>(verification + '/history', undefined, failure)

export const testVerificationProvider = (provider: 'identity' | 'transcription') =>
  apiJson<{ status: string; durationMs: number }>(verification + '/providers/test-' + provider, { method: 'POST' }, failure)

export const fetchVerificationQueue = () => apiJson<VerificationQueue>(verification + '/status', undefined, failure)
export const fetchProviderHealth = () =>
  apiJson<{ ai: ProviderHealth; transcription: ProviderHealth }>(verification + '/providers', undefined, failure)
export const fetchVerificationSchedule = () => apiJson<VerificationSchedule>(verification + '/settings', undefined, failure)
export type VerificationAction = 'run' | 'pause' | 'resume' | 'cancel' | 'retry'
export const controlVerification = (action: VerificationAction) =>
  apiJson<VerificationQueue>(verification + '/' + action, { method: 'POST' }, failure)

export const fetchMetadataHealth = (page: number, issue: MetadataIssue | 'all' | 'priority') =>
  apiJson<{ items: MetadataHealthRow[]; total: number }>(
    metadata + '?' + new URLSearchParams({ page: String(page), pageSize: '20', issue }),
    undefined,
    failure,
  )
export const fetchIdentityEvidence = (bookId: number) => apiJson<IdentityEvidence[]>(metadata + '/' + bookId + '/evidence', undefined, failure)
export const fetchMetadataSuggestions = (bookId: number, fileId: number) =>
  apiJson<Suggestions>(metadata + '/' + bookId + '/suggestions?fileId=' + fileId, undefined, failure)

export function canSuggest(evidence: IdentityEvidence): boolean {
  return (
    !evidence.stale &&
    ['match', 'mismatch'].includes(evidence.status) &&
    !['false_positive', 'needs_recheck'].includes(evidence.reviewStatus ?? '') &&
    (evidence.confidence ?? 0) >= 0.85 &&
    !!evidence.detectedTitle?.trim() &&
    !!evidence.detectedAuthor?.trim()
  )
}
export function parseChapterPoints(input: string): number[] | null {
  const parts = input.split(',').map((part) => part.trim())
  if (parts.length > 4 || parts.some((part) => !/^\d+(?:\.\d{1,3})?$/.test(part))) return null
  const values = parts.map((part) => Math.round(Number(part) * 1000))
  return values.every(Number.isSafeInteger) ? [...new Set(values)] : null
}
export async function previewChapters(bookId: number, points: number[], discover: boolean, signal: AbortSignal) {
  const url = '/api/v1/books/' + bookId + '/chapters'
  const state = await apiJson<{ revision: string }>(url, { signal }, failure)
  return apiJson<{ revision: string; candidates: ChapterCandidate[] }>(
    url + '/assist',
    { ...jsonBody('POST', { baseRevision: state.revision, points, discover }), signal },
    failure,
  )
}
