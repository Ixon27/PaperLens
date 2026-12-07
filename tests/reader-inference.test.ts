import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { TranslationPane } from '../src/web/panels/TranslationPane';
import { SelectionTip } from '../src/web/pdf/SelectionTip';
import { SyncHoverProvider } from '../src/web/state/syncHover';
import type { BlockDto } from '../src/web/types';

const fixtures = vi.hoisted(() => ({ blocks: [] as BlockDto[], selection: 'text', noText: false }));
vi.mock('../src/web/state/paper', () => ({
  usePaper: () => ({ paper: { id: 'optics', pageCount: 3 }, blocks: fixtures.blocks, noText: fixtures.noText }),
}));
vi.mock('../src/web/state/viewer', () => ({ useViewer: () => ({ currentPage: 1, numPages: 3 }) }));
vi.mock('../src/web/state/useJob', () => ({ useJob: () => ({ running: false, job: null }) }));
vi.mock('../src/web/components/Toast', () => ({ useToast: () => vi.fn() }));
vi.mock('react-pdf-highlighter-extended', () => ({
  usePdfHighlighterContext: () => ({
    getViewer: () => undefined,
    getCurrentSelection: () => ({
      type: fixtures.selection,
      content: fixtures.selection === 'area' ? { image: 'data:image/png;base64,Zml4dHVyZQ==' } : { text: 'quartz probe' },
      position: { boundingRect: { pageNumber: 1 } },
    }),
  }),
}));

function block(idx: number, input: Partial<BlockDto>): BlockDto {
  return {
    idx, page: 1, text: 'The original quartz trace.', lines: [[1, 2, 3, 4]], pageW: 600, pageH: 800, isRef: false,
    kind: 'body', translatable: true, spans: [], ko: null, koSentences: null, by: null, ...input,
  };
}

function translation() {
  return renderToStaticMarkup(createElement(SyncHoverProvider, { children: createElement(TranslationPane, { visible: true }) }));
}

beforeEach(() => {
  fixtures.blocks = [];
  fixtures.selection = 'text';
  fixtures.noText = false;
});

it('offers full, separate originals for pending blocks and keeps the PDF jump and continuation available', () => {
  const original = 'A quartz trace records the calibrated intensity over time. '.repeat(4) + '\nFinal line: 20 ns.';
  fixtures.blocks = [block(0, { ko: '저장된 번역' }), block(1, { text: original }), block(2, { text: 'Figure 2. Control trace.', kind: 'caption', page: 2 })];

  const html = translation();
  expect(html).toContain('1/3 문단');
  expect(html).toContain('스크롤 연동');
  expect(html).toContain('이어서 번역');
  expect(html).not.toContain('AI 실행 안내');
  expect(html).toMatch(/data-block="1"[\s\S]*?<details[^>]*><summary[^>]*>미번역 · 원문 보기<\/summary>[\s\S]*?Final line: 20 ns\.<\/p><\/details>[\s\S]*?>원문에서 보기<\/button>/);
  expect(html).toMatch(/data-page="2"[\s\S]*?미번역 · 원문 보기[\s\S]*?Figure 2\. Control trace\./);
  expect(html).toContain(original);
});

it('reads an older paragraph-only translation on completion and still offers local lookup and retranslation options', () => {
  fixtures.blocks = [block(7, { ko: '예전에 저장한 번역 문단입니다.', koSentences: [] })];
  const html = translation();
  expect(html).toContain('1/1 문단');
  expect(html).toContain('예전에 저장한 번역 문단입니다.');
  expect(html).not.toContain('미번역 · 원문 보기');
  expect(html).toMatch(/<button[^>]*aria-haspopup="dialog"[^>]*>다시 번역<\/button>/);
  expect(html).toContain('저장된 용어 찾기');
  expect(html).not.toContain('AI 실행 안내');
});

it('discloses extracted text and reader context on the PDF action, with term lookup outside AI actions', () => {
  const html = renderToStaticMarkup(createElement(SelectionTip));
  expect(html).toMatch(/aria-label="AI 없이 읽기"[\s\S]*?저장된 용어 찾기[\s\S]*?aria-label="AI로 읽기"/);
  expect(html).toContain('선택한 구절과 PDF에서 추출한 논문 텍스트');
  expect(html).toContain('설정의 ‘나에 대해’와 이전 대화');
});

it('discloses the selected image as well as extracted paper text for area explanation, but retains the scan guard', () => {
  fixtures.selection = 'area';
  const html = renderToStaticMarkup(createElement(SelectionTip));
  expect(html).toContain('선택한 영역 이미지와 PDF에서 추출한 논문 텍스트');
  expect(html).not.toContain('저장된 용어 찾기');
  fixtures.noText = true;
  const scan = renderToStaticMarkup(createElement(SelectionTip));
  expect(scan).toMatch(/<button[^>]*disabled=""[^>]*>AI로 영역 설명<\/button>/);
  expect(scan).toContain('텍스트 레이어가 없는 스캔본');
});
