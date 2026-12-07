import type { ChapterPause } from '@bookorbit/types';

export interface ChapterAssistCandidate {
  pointMs: number;
  sampleStartMs: number;
  sampleEndMs: number;
  title: string | null;
  evidence: string | null;
  source: 'spoken_heading' | 'ebook_toc' | null;
  approximate: true;
  model: string;
}

const HEADING =
  /^(?:chapter|part|book)\s+(?:[0-9]+|[ivxlcdm]+|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)(?:[- ](?:one|two|three|four|five|six|seven|eight|nine))?)(?=$|[\s.,:;!–—-])|^(?:prologue|epilogue|introduction)(?=$|[\s.,:;!–—-])/i;

function normalize(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** Select nearby pause ends, not model-generated timestamps. Discovery is deliberately bounded. */
export function selectChapterSamples(pointMs: number, pauses: readonly ChapterPause[], discover: boolean): number[] {
  const eligible = pauses.filter((pause) => pause.endMs > pause.startMs && pause.endMs - pause.startMs >= (discover ? 800 : 350));
  const ordered = [...eligible].sort((a, b) =>
    discover ? b.endMs - b.startMs - (a.endMs - a.startMs) : Math.abs(a.endMs - pointMs) - Math.abs(b.endMs - pointMs),
  );
  const picked: number[] = [];
  for (const pause of ordered) {
    const start = Math.max(0, pause.endMs - 250);
    if (picked.some((value) => Math.abs(value - start) < 5000)) continue;
    picked.push(start);
    if (picked.length >= (discover ? 2 : 1)) break;
  }
  return picked.length ? picked.sort((a, b) => a - b) : [Math.max(0, pointMs - 500)];
}

/** Only headings at the start of sampled speech are useful evidence. Never invent a title. */
export function matchSpokenChapter(transcript: string, ebookTitles: readonly string[]) {
  const text = transcript.trim().replace(/^[\s"'“”]+/, '');
  const match = HEADING.exec(text);
  if (!match) return null;
  const evidence = match[0].trim();
  const normalized = normalize(evidence);
  const candidates = ebookTitles.filter((title) => {
    const titleKey = normalize(title);
    return titleKey === normalized || titleKey.startsWith(normalized + ' ');
  });
  if (candidates.length === 1) {
    return { title: candidates[0]!, evidence, source: 'ebook_toc' as const };
  }
  return { title: evidence.charAt(0).toUpperCase() + evidence.slice(1), evidence, source: 'spoken_heading' as const };
}
