import { Children, createElement, isValidElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Router } from 'wouter';
import { ApiError } from '../src/web/api';
import { LibrarySearchMatch, LibrarySearchScope, matchesFolder, PdfImportActions, uploadPdfBatch } from '../src/web/pages/Library';
import { LibraryReader } from '../src/web/pages/LibraryReader';
import type { JobDto, PaperDto } from '../src/web/types';

vi.mock('pdfjs-dist', () => ({ TextLayer: vi.fn() }));
vi.mock('../src/web/pdf/usePdfDocument', () => ({ usePdfDocument: vi.fn(() => null) }));
import { usePdfDocument } from '../src/web/pdf/usePdfDocument';

afterEach(() => vi.unstubAllGlobals());

const render = (element: ReactElement) => renderToStaticMarkup(createElement(Router, { ssrPath: '/', children: element }));
const button = (actions: ReactElement<{ children: ReactElement[] }>, label: string) => {
  const match = Children.toArray(actions.props.children).find((child) =>
    isValidElement<{ children: string }>(child) && child.type === 'button' && child.props.children === label,
  );
  return isValidElement<{ onClick(): void }>(match) ? match : null;
};

const paper: PaperDto = {
  id: 'preview', title: 'A paper', authors: [], year: null, journal: null, volume: null, issue: null, pages: null,
  doi: '10.1234/example', arxivId: null, openalexId: null, hasPdf: false, pageCount: null, field: null,
  fieldSuggested: null, createdAt: '2026-01-01', lastOpenedAt: null, starred: false, readStatus: 'unread', folderIds: [],
  status: { analysis: false, analysisState: 'none', analysisRunning: false, mindmap: false, translation: { done: 0, total: 0 }, blockCount: 0, comparisonText: false },
  job: null, importJob: null,
};
const preview = (overrides: Partial<PaperDto> = {}) => render(createElement(LibraryReader, { paper: { ...paper, ...overrides }, onChanged: async () => {} }));
const importJob = (status: JobDto['status'], extra: Partial<JobDto> = {}): JobDto => ({
  id: 'import', kind: 'import', status, progress: 0.3, message: null, error: null, ...extra,
});

describe('automatic field folders', () => {
  it('keeps unknown papers distinct from general and includes them in the library', () => {
    expect(matchesFolder(paper, 'all')).toBe(true);
    expect(matchesFolder(paper, 'unfiled')).toBe(true);
    expect(matchesFolder(paper, 'field:unknown')).toBe(true);
    expect(matchesFolder(paper, 'field:general')).toBe(false);
    expect(matchesFolder({ ...paper, field: 'general' }, 'field:general')).toBe(true);
    expect(matchesFolder(paper, 'field:invalid')).toBe(false);
  });

  it('includes a paper in both personal folders independently of its field', () => {
    const shared: PaperDto = { ...paper, folderIds: ['A', 'B'], field: 'life' };
    expect(['all', 'A', 'B', 'C', 'unfiled', 'field:life'].filter((id) => matchesFolder(shared, id))).toEqual(['all', 'A', 'B', 'field:life']);
  });

  it('uses a suggestion only until a field is confirmed', () => {
    const suggested = { ...paper, fieldSuggested: 'life' } as const;
    const confirmed = { ...suggested, field: 'medicine' } as const;
    expect(matchesFolder(suggested, 'field:life')).toBe(true);
    expect(matchesFolder(suggested, 'field:unknown')).toBe(false);
    expect(matchesFolder(confirmed, 'field:medicine')).toBe(true);
    expect(matchesFolder(confirmed, 'field:life')).toBe(false);
  });
});

describe('library import recovery', () => {
  it('offers another file, not a retry, when an all-invalid drop never uploads anything', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const { successes, failures } = await uploadPdfBatch([new File(['invalid'], 'notes.docx')], null);
    expect(successes).toEqual([]);
    expect(failures).toEqual([{ message: 'notes.docx: PDF 파일만 가져올 수 있습니다' }]);
    expect(fetch).not.toHaveBeenCalled();
    const onChoose = vi.fn();
    const actions = PdfImportActions({ failures, destinationName: '내 폴더 미지정', disabled: false, canChoose: true, onChoose, onRetry: vi.fn() });
    button(actions, '다른 PDF 선택')?.props.onClick();
    expect(onChoose).toHaveBeenCalledOnce();
    expect(button(actions, '실패한 PDF 다시 시도')).toBeNull();
  });

  it('keeps a successful PDF and retries only the failed transient file even with duplicate names', async () => {
    const files = [new File(['valid data'], 'experiment.pdf'), new File(['unreadable'], 'broken.pdf'), new File(['retry data'], 'experiment.pdf')];
    const fetch = vi.fn().mockResolvedValueOnce(Response.json([
      { name: 'experiment.pdf', paperId: 'first', folderIds: ['scope'] },
      { name: 'broken.pdf', error: '읽을 수 없는 PDF', retryable: false },
      { name: 'experiment.pdf', error: '일시적 오류', retryable: true },
    ])).mockResolvedValueOnce(Response.json([{ name: 'experiment.pdf', paperId: 'second', folderIds: ['scope'] }]));
    vi.stubGlobal('fetch', fetch);
    const batch = await uploadPdfBatch(files, 'physics', 'scope');
    expect(batch.successes.map(({ paperId }) => paperId)).toEqual(['first']);
    expect(batch.failures.map(({ message }) => message)).toEqual(['broken.pdf: 읽을 수 없는 PDF', 'experiment.pdf: 일시적 오류']);
    const onRetry = vi.fn((retry: File[]) => uploadPdfBatch(retry, 'physics', 'scope'));
    const actions = PdfImportActions({ failures: batch.failures, destinationName: '내 폴더에 추가: 연구', disabled: false, canChoose: true, onChoose: vi.fn(), onRetry });
    expect(render(actions)).toContain('다시 시도 시 내 폴더에 추가: 연구');
    button(actions, '실패한 PDF 다시 시도')?.props.onClick();
    const result = onRetry.mock.results[0];
    if (result?.type !== 'return') throw new Error('The retry action did not start an upload');
    const retried = await result.value;
    expect(retried.successes.map(({ paperId }) => paperId)).toEqual(['second']);
    const request = fetch.mock.calls[1][1].body as FormData;
    const documents = request.getAll('file') as File[];
    expect(await Promise.all(documents.map((file) => file.text()))).toEqual(['retry data']);
    expect(request.get('folderId')).toBe('scope');
    expect(request.get('field')).toBe('physics');
  });
});

describe('PDF preview availability', () => {
  it('distinguishes queued and running import from a missing attachment without offering conflicting actions', () => {
    const queued = preview({ importJob: importJob('queued') });
    expect(queued).toContain('PDF 가져오기 대기 중');
    const running = preview({ importJob: importJob('running', { message: '공개 PDF 찾는 중' }) });
    expect(running).toContain('PDF 가져오는 중…');
    expect(running).toContain('공개 PDF 찾는 중');
    for (const markup of [queued, running]) {
      expect(markup).not.toMatch(/첨부된 PDF가 없습니다|PDF 직접 첨부|PDF 가져오기 다시 시도/);
    }
  });

  it('shows the reason, retry action, and a real PDF attachment destination after a failed import', () => {
    const markup = preview({ importJob: importJob('error', { error: '공개 PDF를 내려받지 못했습니다' }) });
    expect(markup).toMatch(/role="alert"[^>]*>PDF를 가져오지 못했습니다\.<small>공개 PDF를 내려받지 못했습니다/);
    expect(markup).toMatch(/<button[^>]*>PDF 가져오기 다시 시도<\/button>/);
    expect(markup).toMatch(/<a[^>]*href="\/paper\/preview\?view=read"[^>]*>PDF 직접 첨부<\/a>/);
    const noOpenPdf = preview({ importJob: importJob('done', { message: '공개 PDF를 찾지 못했습니다' }) });
    expect(noOpenPdf).toContain('PDF 없이 논문 정보만 저장되었습니다.');
    expect(noOpenPdf).toContain('PDF 가져오기 다시 시도');
    const missing = preview();
    expect(missing).toContain('첨부된 PDF가 없습니다.');
    expect(missing).toContain('PDF 직접 첨부');
    expect(missing).not.toContain('PDF 가져오기 다시 시도');
  });

  it('distinguishes a known attachment being loaded from an unavailable file', () => {
    expect(preview({ hasPdf: true })).toContain('PDF 불러오는 중…');
    vi.mocked(usePdfDocument).mockReturnValueOnce(new ApiError(404, 'PDF가 없습니다.'));
    const markup = preview({ hasPdf: true });
    expect(markup).toContain('첨부된 PDF 파일을 찾지 못했습니다.');
    expect(markup).not.toContain('PDF 직접 첨부');
  });
});

describe('library search result display', () => {
  it.each([0, 2])('offers the full result count with %s narrow matches, and no widening once already there', (visible) => {
    const onWiden = vi.fn();
    const narrow = render(createElement(LibrarySearchScope, { visible, total: 4, onWiden }));
    expect(narrow).toContain(`현재 보기 ${visible}편 · 범위 밖 ${4 - visible}편`);
    expect(narrow).toMatch(/<button[^>]*>전체 논문에서 검색 \(4편\)<\/button>/);
    expect(render(createElement(LibrarySearchScope, { visible: 4, total: 4, onWiden }))).not.toContain('전체 논문에서 검색');
  });

  it('marks mixed evidence as text and never renders a false page link or markup from notes', () => {
    const html = render(createElement(LibrarySearchMatch, { paperId: 'preview', match: {
      source: 'title', snippet: 'Quantum transport', ranges: [{ start: 0, end: 7 }], highlightId: null, page: null, location: 'dispersed',
      related: [{ source: 'note', snippet: '<img src=x> test', ranges: [{ start: 12, end: 16 }] }],
    } }));
    expect(html).toContain('<mark>Quantum</mark>');
    expect(html).toContain('&lt;img src=x&gt; <mark>test</mark>');
    expect(html).toContain('검색어가 여러 위치에 있어 한 곳으로 이동할 수 없습니다.');
    expect(html).not.toMatch(/<a\s|<img\s/);
  });

  it('links the verified block and the verified annotation to their distinct targets', () => {
    const body = render(createElement(LibrarySearchMatch, { paperId: 'preview', match: {
      source: 'body', snippet: 'Found resonator', ranges: [{ start: 6, end: 15 }], highlightId: null, page: 4, blockIdx: 0, quote: 'resonator',
    } }));
    expect(body).toContain('href="/paper/preview?view=read&amp;sourceBlock=0#p-4~resonator"');
    const note = render(createElement(LibrarySearchMatch, { paperId: 'preview', match: {
      source: 'note', snippet: 'Found memo', ranges: [{ start: 6, end: 10 }], highlightId: 'real-annotation', page: 2,
    } }));
    expect(note).toContain('href="/paper/preview?view=read#highlight-real-annotation"');
  });
});
