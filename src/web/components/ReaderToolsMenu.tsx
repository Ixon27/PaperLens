import { Check, ChevronDown, CircleAlert, SlidersHorizontal } from 'lucide-react';
import type { BackgroundResultNotice, ReaderResultTool } from '../state/backgroundNotices';

const RESULT_LABELS: Record<ReaderResultTool, string> = {
  import: 'PDF 추가', translation: '번역', analysis: '심층 분석', addons: '추가 분석',
  summary: '요약', keywords: '핵심 용어', mindmap: '마인드맵', quiz: '퀴즈',
  presentation: '발표 준비', lineage: '인용 계보', references: '인용·관련 논문',
};

function noticeLabel({ target, status }: BackgroundResultNotice) {
  const result = target.kind === 'tool' ? RESULT_LABELS[target.tool] : target.kind === 'figure' ? '그림·표 설명' : '논문 비교';
  return `${result} ${status === 'error' ? '실패' : '완료'}`;
}

export function ReaderToolsMenu({ notices, open, buttonRef, onToggle, onOpen, children }: {
  notices: readonly BackgroundResultNotice[];
  open: boolean;
  buttonRef: React.Ref<HTMLButtonElement>;
  onToggle(): void;
  onOpen(notice: BackgroundResultNotice): void;
  children: React.ReactNode;
}) {
  const failed = notices.some((notice) => notice.status === 'error');
  return <>
    <button type="button" ref={buttonRef} className="reader-button" aria-expanded={open} aria-controls="reader-tools-list" onClick={onToggle}>
      <SlidersHorizontal size={16} aria-hidden="true" />더 보기
      {notices.length > 0 && <span className="reader-results" data-failed={failed || undefined}>
        {failed && <CircleAlert size={14} aria-hidden="true" />}결과 {notices.length}
        {failed && <span className="sr-only"> 실패 포함</span>}
      </span>}
      <ChevronDown className="reader-tool-chevron" size={14} aria-hidden="true" />
    </button>
    <div id="reader-tools-list" className="reader-tools-list" hidden={!open}>
      {notices.length > 0 && (
        <div className="reader-tool-group" role="group" aria-label="이 논문의 작업 결과">
          <p>이 논문의 작업 결과</p>
          {notices.map((notice) => {
            const Icon = notice.status === 'error' ? CircleAlert : Check;
            return <button type="button" key={notice.jobId} onClick={() => onOpen(notice)}>
              <Icon size={15} aria-hidden="true" />{noticeLabel(notice)}: 결과 보기
            </button>;
          })}
        </div>
      )}
      {children}
    </div>
    <span className="sr-only" role="status" aria-atomic="false" aria-relevant="additions">
      {notices.map((notice) => <span key={notice.jobId}>{noticeLabel(notice)}. </span>)}
    </span>
  </>;
}
