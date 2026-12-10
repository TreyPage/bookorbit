vi.mock('unzipper', () => ({ Open: { file: vi.fn() } }));

import * as unzipper from 'unzipper';

import { extractEpubContentEvidence } from './epub-content-evidence';

const openFile = (unzipper as any).Open.file as vi.Mock;

function zipFile(path: string, content: string, uncompressedSize = Buffer.byteLength(content)) {
  return { path, uncompressedSize, buffer: () => Promise.resolve(Buffer.from(content)) };
}

describe('extractEpubContentEvidence', () => {
  beforeEach(() => vi.resetAllMocks());

  it('extracts a bounded reading-order sample and flags likely title pages', async () => {
    const container = '<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>';
    const opf =
      '<package><manifest><item id="title" href="title.xhtml" media-type="application/xhtml+xml"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="title"/><itemref idref="chapter"/></spine></package>';
    openFile.mockResolvedValue({
      files: [
        zipFile('META-INF/container.xml', container),
        zipFile('OPS/book.opf', opf),
        zipFile('OPS/title.xhtml', '<html><body><h1>Example Novel</h1><p>By Jane Author</p></body></html>'),
        zipFile('OPS/chapter.xhtml', '<html><body><script>ignored()</script><p>Chapter One: The Beginning</p></body></html>'),
      ],
    });

    await expect(extractEpubContentEvidence('/books/example.epub')).resolves.toEqual({
      documents: [
        expect.objectContaining({ path: 'OPS/title.xhtml', text: 'Example Novel By Jane Author', likelyTitlePage: true }),
        expect.objectContaining({ path: 'OPS/chapter.xhtml', text: 'Chapter One: The Beginning', likelyTitlePage: false }),
      ],
      truncated: false,
    });
  });

  it('prioritizes a copyright page beyond the initial spine window', async () => {
    const container = '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>';
    const items = Array.from({ length: 30 }, (_, index) => '<itemref idref="chapter' + index + '"/>').join('');
    const opf =
      '<package><manifest><item id="copyright" href="copyright.xhtml" media-type="application/xhtml+xml"/></manifest><spine>' +
      items +
      '<itemref idref="copyright"/></spine></package>';
    openFile.mockResolvedValue({
      files: [
        zipFile('META-INF/container.xml', container),
        zipFile('book.opf', opf),
        zipFile('copyright.xhtml', '<html><body>Copyright Jane Author</body></html>'),
      ],
    });

    const result = await extractEpubContentEvidence('/books/example.epub');
    expect(result.documents[0]).toMatchObject({ path: 'copyright.xhtml', likelyTitlePage: true });
    expect(result.truncated).toBe(true);
  });

  it('reports missing reading-order documents even beyond the evidence sample', async () => {
    const container = '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>';
    const opf =
      '<package><manifest><item id="missing" href="missing.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="missing"/></spine></package>';
    openFile.mockResolvedValue({ files: [zipFile('META-INF/container.xml', container), zipFile('book.opf', opf)] });

    const result = await extractEpubContentEvidence('/books/broken.epub');
    expect(result.integrityIssues).toContain('EPUB reading order references a missing archive document');
  });

  it('collects distinct additional evidence beyond the initial spine window', async () => {
    const entries = Array.from({ length: 32 }, (_, i) => ({ id: 'p' + i, path: 'p' + i + '.xhtml' }));
    const opf = '<package><manifest>' + entries.map(e => '<item id="' + e.id + '" href="' + e.path + '" media-type="application/xhtml+xml"/>').join('') +
      '</manifest><spine>' + entries.map(e => '<itemref idref="' + e.id + '"/>').join('') + '</spine></package>';
    openFile.mockResolvedValue({ files: [
      zipFile('META-INF/container.xml', '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'),
      zipFile('book.opf', opf),
      ...entries.map(e => zipFile(e.path, '<html><body>' + e.id + '</body></html>')),
    ] });
    const result = await extractEpubContentEvidence('/books/example.epub', { expanded: true, excludePaths: entries.slice(0, 24).map(e => e.path) });
    expect(result.documents.map(d => d.path)).toEqual(entries.slice(24).map(e => e.path));
  });

  it('rejects archives without a container document', async () => {
    openFile.mockResolvedValue({ files: [] });
    await expect(extractEpubContentEvidence('/books/broken.epub')).rejects.toThrow('EPUB container.xml is missing');
  });

  it('skips oversized XHTML documents instead of loading them into the verifier', async () => {
    const container = '<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>';
    const opf =
      '<package><manifest><item id="large" href="large.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="large"/></spine></package>';
    openFile.mockResolvedValue({
      files: [zipFile('META-INF/container.xml', container), zipFile('book.opf', opf), zipFile('large.xhtml', '<html/>', 65 * 1024)],
    });

    await expect(extractEpubContentEvidence('/books/large.epub')).resolves.toEqual({ documents: [], truncated: true });
  });
});
