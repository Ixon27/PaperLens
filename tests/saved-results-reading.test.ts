import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { anchorId, anchorOf } from '../src/shared/explain';
import type { FigureSpec } from '../src/shared/figure-spec';
import type { PresentationAnalysis, PresentationResponse } from '../src/shared/presentation';
import type { QuizQuestion, QuizResponse } from '../src/shared/quiz';
import { FiguresPanel } from '../src/web/panels/FiguresPanel';
import { HighlightsPanel } from '../src/web/panels/HighlightsPanel';
import { OverviewPanel } from '../src/web/panels/OverviewPanel';
import { PresentationPanel } from '../src/web/panels/PresentationPanel';
import { QuizPanel } from '../src/web/panels/QuizPanel';
import { createPaperEdits } from '../src/web/state/paperEdits';
import { PaperEditsContext } from '../src/web/state/paperLeave';
import type { BlockDto, HighlightDto, JobDto } from '../src/web/types';

const fixtures = vi.hoisted(() => ({
  data: undefined as unknown,
  error: null as string | null,
  job: null as JobDto | null,
  blocks: [] as Partial<BlockDto>[],
  highlights: [] as HighlightDto[],
  summary: null as { content: string; by: { engine: 'codex'; model: string } } | null,
}));
vi.mock('../src/web/state/paper', () => ({
  usePaper: () => ({ paper: { id: 'atlas', hasPdf: true }, blocks: fixtures.blocks, highlights: fixtures.highlights }),
}));
vi.mock('../src/web/state/viewer', () => ({
  useViewer: () => ({
    compact: true, tab: 'figures', panelVisible: true, numPages: 3, jumpToPage: () => {},
    discussion: { destination: null, entries: [] },
  }),
}));
vi.mock('../src/web/state/useJob', () => ({
  useJob: () => ({ loaded: true, running: false, job: fixtures.job, loadError: null }),
}));
vi.mock('../src/web/state/models', () => ({ useModelCatalog: () => ({ catalog: null }), refreshCatalog: vi.fn() }));
vi.mock('../src/web/state/useArtifact', () => ({
  useArtifact: () => ({ artifact: fixtures.summary, error: null, load: vi.fn() }),
}));
vi.mock('../src/web/state/backgroundNotices', () => ({ useBackgroundResultView: () => {} }));
vi.mock('../src/web/panels/useResultData', () => ({
  useResultData: () => ({ data: fixtures.data, error: fixtures.error, loading: false }),
}));
vi.mock('../src/web/pdf/PdfPane', () => ({ toAppHighlight: (highlight: HighlightDto) => highlight }));

const date = '2026-11-07T10:00:00.000Z';
const by = { engine: 'codex', model: 'local-fixture' } as const;
const analysis: PresentationAnalysis = { status: 'none', updatedAt: null, callsDone: null, truncated: false };
const quote = 'A calibrated optical resonator';
const source = { page: 1, blockIdx: 0, start: 0, end: quote.length, quote };
const figure: FigureSpec = {
  kind: 'table', title: 'Saved optical readings', takeaway: 'Two recorded values', howTo: 'Read across the row', approx: false,
  sources: [], notes: [], columns: [{ key: 'result', label: 'Calibration result', numeric: true }], rows: [{ result: 12 }, { result: 23 }],
};

type CaptionFixture = Pick<BlockDto, 'page' | 'text' | 'kind' | 'isRef'>;
const caption = (page: number, text: string): CaptionFixture => ({ page, text, kind: 'caption', isRef: false });
const widget = (block: CaptionFixture) => ({ anchor: anchorId(anchorOf([block], 0)!), spec: figure, imageUrl: null, by, updatedAt: date });

beforeEach(() => {
  fixtures.data = undefined;
  fixtures.error = null;
  fixtures.job = null;
  fixtures.blocks = [{ idx: 0, kind: 'body', isRef: false, page: 1, text: 'A calibrated optical resonator produces a stable optical signal.' }];
  fixtures.highlights = [];
  fixtures.summary = null;
});

describe('saved reader panels', () => {
  it('keeps the detailed summary closed when the saved result only has a short summary and an empty heading', () => {
    fixtures.summary = { content: '#### 3줄 요약\n\nCalibration used a reference trace.\n\n#### Methods\n\n', by };
    const html = renderToStaticMarkup(createElement(OverviewPanel));
    expect(html).toContain('Calibration used a reference trace.');
    expect(html).toContain('저장된 자세한 요약이 없습니다.');
    expect(html).toMatch(/<button id="overview-summary"[^>]+aria-expanded="false"[^>]+disabled/);
  });

  it('reads a saved widget before earlier unsaved captions and leaves generator controls closed', () => {
    const savedCaption = caption(2, 'Figure 2. Reference trace');
    fixtures.blocks = [caption(1, 'Figure 1. Calibration hardware'), savedCaption];
    fixtures.data = { items: [widget(savedCaption)], running: [] };
    const html = renderToStaticMarkup(createElement(FiguresPanel));
    expect(html).toMatch(/Saved optical readings[\s\S]*Figure 1\. Calibration hardware/);
    expect(html).toContain('Calibration result');
    expect(html).toContain('위젯 다시 만들기 옵션');
    expect(html).not.toContain('AI 실행 안내');
    expect(html).not.toContain('<select');
  });

  it('does not lose a readable widget when the original caption is missing from the local extraction', () => {
    fixtures.blocks = [];
    fixtures.data = { items: [widget(caption(2, 'Figure 2. Reference trace'))], running: [] };
    const html = renderToStaticMarkup(createElement(FiguresPanel));
    expect(html).toContain('Saved optical readings');
    expect(html).not.toContain('위젯 다시 만들기 옵션');
  });

  it('keeps saved slides and local export available during a refresh error, without showing paid replacement options', () => {
    fixtures.data = {
      analysis,
      presentation: {
        version: 1, paperTitle: 'Optics notes', title: 'Saved talk', durationMinutes: 3, createdAt: date, by, analysis,
        slides: [{ title: 'Calibration', seconds: 180, bullets: ['Recorded trace'], script: 'Introduce the diagram.', sources: [source] }], questions: [],
      },
    } satisfies PresentationResponse;
    fixtures.error = 'Temporary local read failure';
    const html = renderToStaticMarkup(createElement(PresentationPanel));
    expect(html).toMatch(/발표 자료 불러오기 실패: Temporary local read failure[\s\S]*Saved talk[\s\S]*Recorded trace/);
    expect(html).toContain('다시 불러오기');
    expect(html).toContain('저장된 자료 Markdown 내보내기');
    expect(html).not.toContain('발표 시간 (분)');
    expect(html).not.toContain('AI 실행 안내');
  });

  it('shows the planned AI request before a fresh presentation can be started', () => {
    fixtures.data = { presentation: null, analysis } satisfies PresentationResponse;
    const html = renderToStaticMarkup(createElement(PresentationPanel));
    expect(html).toMatch(/AI 실행 안내[\s\S]*새 생성 기본 1회 요청[\s\S]*발표 자료 만들기/);
  });

  it('keeps saved quiz questions readable after another batch fails without opening the generator', () => {
    fixtures.job = { id: 'run-two', kind: 'quiz', status: 'error', progress: 0, message: null, error: 'The new batch could not be completed.' };
    fixtures.data = {
      quiz: { version: 2, batches: [{ id: 'run-one', createdAt: date, by, questions: Array.from({ length: 10 }, (_, index) => ({
        id: `q${index}`, question: `Which trace was sampled (${index + 1})?`, choices: ['Red', 'Green', 'Blue', 'None'], correctIndex: 0,
        explanation: 'The red trace represents the reference.', source,
      })) }] },
    } satisfies QuizResponse;
    const html = renderToStaticMarkup(createElement(QuizPanel));
    expect(html).toContain('Which trace was sampled (1)?');
    expect(html).toMatch(/role="alert"[^>]*>퀴즈 생성 실패: The new batch could not be completed\./);
    expect(html).not.toContain('현재 선택한 답이 초기화됩니다');
    expect(html).toContain('문항 추가 옵션');
    expect(html).not.toContain('AI 실행 안내');
    expect(html).not.toContain('추가 10문항 만들기');
  });

  it('describes the answer reset beside a quiz batch selector that can switch batches', () => {
    const batches = ['first', 'second'].map((id) => ({
      id, createdAt: date, by, questions: Array.from({ length: 10 }, (_, index): QuizQuestion => ({
        id: `${id}-${index}`, question: `Identify the ${id} signal.`, choices: ['Red', 'Green', 'Blue', 'None'], correctIndex: 0,
        explanation: 'Red is the reference.', source,
      })),
    }));
    fixtures.data = { quiz: { version: 2, batches } } satisfies QuizResponse;
    const html = renderToStaticMarkup(createElement(QuizPanel));
    const description = html.match(/<select[^>]+aria-label="퀴즈 묶음"[^>]+aria-describedby="([^"]+)"/)?.[1];
    expect(description).toBeTruthy();
    expect(html).toContain('value="first"');
    expect(html).toContain('value="second" selected=""');
    expect(html).toMatch(new RegExp(`<p id="${description}"[^>]*>문항 묶음을 바꾸면 현재 선택한 답이 초기화됩니다`));
  });

  it('shows a long quote and its saved memo under the correct page without putting each item in edit mode', () => {
    const highlight = (pageNumber: number, text: string, note: string): HighlightDto => ({
      id: `h${pageNumber}`, type: 'text', color: 'yellow', text, note, imageUrl: null, createdAt: date,
      position: { boundingRect: { pageNumber, x1: 90, y1: 120, x2: 500, y2: 180, width: 612, height: 792 }, rects: [] },
    });
    const longQuote = 'The recorded signal contains an isolated reference peak. '.repeat(5) + 'End of full quote.';
    fixtures.highlights = [highlight(3, 'On the final page.', 'Final memo'), highlight(1, longQuote, 'Saved memo for the first page')];
    const html = renderToStaticMarkup(createElement(PaperEditsContext.Provider, { value: createPaperEdits() }, createElement(HighlightsPanel)));
    expect(html).toMatch(/>1쪽<[\s\S]*인용문 전체 보기[\s\S]*End of full quote\.[\s\S]*Saved memo for the first page[\s\S]*>3쪽<[\s\S]*Final memo/);
    expect(html).toContain('PDF 원문 보기');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('하이라이트 삭제');
  });
});
