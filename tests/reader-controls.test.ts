import { Children, createElement, isValidElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { ChatModelPicker } from '../src/web/components/ChatModelPicker';
import { JobBar } from '../src/web/components/JobBar';
import { ReaderToolsMenu } from '../src/web/components/ReaderToolsMenu';
import type { BackgroundResultNotice, ReaderResultTool } from '../src/web/state/backgroundNotices';
import { explanationMarkerLabel } from '../src/web/pdf/ExplainLayer';
import type { JobDto } from '../src/web/types';

vi.mock('../src/web/state/models', () => ({ useModelCatalog: () => ({ catalog: null, loading: true, error: null }), refreshCatalog: vi.fn() }));

function notice(tool: ReaderResultTool, status: BackgroundResultNotice['status'] = 'done'): BackgroundResultNotice {
  return { jobId: `job-${tool}`, paperIds: ['atlas'], target: { kind: 'tool', tool }, status };
}

it.each([
  { notices: [], labels: [] },
  { notices: [notice('summary')], labels: ['요약 완료'] },
  { notices: [notice('keywords'), notice('summary')], labels: ['핵심 용어 완료', '요약 완료'] },
  { notices: [notice('translation', 'error'), notice('analysis')], labels: ['번역 실패', '심층 분석 완료'] },
])('opens each result from one reader menu: $labels', ({ notices, labels }) => {
  const onOpen = vi.fn();
  const menu = ReaderToolsMenu({ notices, open: true, buttonRef: null, onToggle: vi.fn(), onOpen, children: null });
  const html = renderToStaticMarkup(menu);
  expect(html.match(/aria-controls="reader-tools-list"/g)).toHaveLength(1);
  const trigger = html.match(/<button[^>]*>.*?<\/button>/)?.[0] ?? '';
  expect(trigger).toContain('더 보기');
  expect(trigger.match(/결과 \d+/g) ?? []).toEqual(labels.length ? [`결과 ${labels.length}`] : []);
  expect(trigger.includes('실패 포함')).toBe(labels.includes('번역 실패'));
  expect(html.includes('이 논문의 작업 결과')).toBe(labels.length > 0);
  expect(html).toContain('role="status"');
  expect(onOpen).not.toHaveBeenCalled();
  const results: string[] = [];
  function selectResults(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (!isValidElement<{ children?: ReactNode; onClick(): void }>(child)) return;
      if (child.type !== 'button') return selectResults(child.props.children);
      const label = renderToStaticMarkup(child).match(/([^<>]+): 결과 보기<\/button>/)?.[1];
      if (label) {
        results.push(label);
        child.props.onClick();
      }
    });
  }
  selectResults(menu);
  expect(results).toEqual(labels);
  expect(onOpen.mock.calls.map(([result]) => result.jobId)).toEqual(notices.map(({ jobId }) => jobId));
});

it('offers an actionable conversation model selector before configuration is available', () => {
  const html = renderToStaticMarkup(createElement(ChatModelPicker, { value: null, disabled: false, onChange: () => {} }));
  const button = html.match(/<button[^>]*aria-haspopup="dialog"[^>]*>.*?<\/button>/)?.[0];
  expect(button).toContain('대화 모델');
  expect(button).not.toMatch(/\sdisabled(?:=|[\s>])/);
});

it('exposes progress and changing messages without putting each update in the status announcement', () => {
  for (const [progress, message] of [[0.2, '원문 확인 중'], [0.6, '문항 작성 중']] as const) {
    const html = renderToStaticMarkup(createElement(JobBar, {
      job: { id: 'reader-job', kind: 'quiz', status: 'running', progress, message, error: null },
      label: '퀴즈 생성 중…', onCancel: () => {},
    }));
    expect(html).toMatch(new RegExp(`role="progressbar"[^>]*aria-valuenow="${progress * 100}"`));
    expect(html).toMatch(/role="status"[^>]*>퀴즈 생성 중…<\/span>/);
    expect(html).toContain(message);
  }
});

it('raises a visible alert for an in-view job failure but not for cancellation', () => {
  const job: JobDto = { id: 'reader-job', kind: 'quiz', status: 'error', progress: 0.4, message: null, error: '생성에 실패했습니다.' };
  const failed = renderToStaticMarkup(createElement(JobBar, { job, onCancel: () => {} }));
  const cancelled = renderToStaticMarkup(createElement(JobBar, { job: { ...job, error: '취소됨' }, onCancel: () => {} }));
  expect(failed).toMatch(/role="alert"[^>]*>생성에 실패했습니다\./);
  expect(cancelled).not.toContain('role="alert"');
});

it('names saved figure, table, and section explanations by identity even on the same page', () => {
  const page = 7;
  const action = '저장된 설명 열기';
  expect([
    explanationMarkerLabel({ type: 'figure', page, key: 'Fig. 1. Laser apparatus' }, action),
    explanationMarkerLabel({ type: 'figure', page, key: 'Fig. 2A. Interference pattern' }, action),
    explanationMarkerLabel({ type: 'table', page, key: 'Table 1. Interference data' }, action),
    explanationMarkerLabel({ type: 'section', page, key: '3. Experimental results' }, action),
  ]).toEqual([
    `Figure 1 · 7쪽 · ${action}`,
    `Figure 2A · 7쪽 · ${action}`,
    `Table 1 · 7쪽 · ${action}`,
    `섹션 3. Experimental results · 7쪽 · ${action}`,
  ]);
});
