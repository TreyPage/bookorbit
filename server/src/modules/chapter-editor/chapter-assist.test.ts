import { matchSpokenChapter, selectChapterSamples } from './chapter-assist';

describe('chapter assistance', () => {
  it('uses a unique matching EPUB heading', () => {
    expect(matchSpokenChapter('Chapter 12. The sea was quiet.', ['Chapter 12: The Crossing', 'Chapter 13'])).toEqual({
      title: 'Chapter 12: The Crossing',
      evidence: 'Chapter 12',
      source: 'ebook_toc',
    });
  });

  it('does not invent an alignment for ambiguous headings', () => {
    expect(matchSpokenChapter('Chapter 1. Once upon a time.', ['Chapter 1: A', 'Chapter 1: B'])).toMatchObject({
      title: 'Chapter 1',
      source: 'spoken_heading',
    });
  });

  it('does not use a chapter reference inside narrative speech', () => {
    expect(matchSpokenChapter('He had read chapter 12 yesterday.', ['Chapter 12'])).toBeNull();
  });

  it('ranks the closest pause for boundary checking', () => {
    expect(
      selectChapterSamples(
        10000,
        [
          { startMs: 2000, endMs: 4000 },
          { startMs: 9000, endMs: 10100 },
        ],
        false,
      ),
    ).toEqual([9850]);
  });

  it('limits discovery to two separated long pauses', () => {
    expect(
      selectChapterSamples(
        10000,
        [
          { startMs: 1000, endMs: 3000 },
          { startMs: 3500, endMs: 6500 },
          { startMs: 16000, endMs: 18500 },
        ],
        true,
      ),
    ).toEqual([6250, 18250]);
  });
});
