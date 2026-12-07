import { BookOpen, ChevronLeft, ChevronRight, FileSearch } from 'lucide-react';
import { GlobalWorkerOptions, getDocument, MissingPDFException, TextLayer, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/web/pdf_viewer.css';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'wouter';
import type { PaperDto } from '../types';
import { flushReadingPage, readingPage, rememberReadingPage } from '../state/readingPosition';
import './LibraryReader.css';

const MAX_BITMAP_EDGE = 4096;

function LibraryPdfPage({ pdf, pageNumber }: { pdf: PDFDocumentProxy; pageNumber: number }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    const viewport = viewportRef.current!;
    const sheet = sheetRef.current!;
    const canvas = canvasRef.current!;
    const text = textRef.current!;
    let active = true;
    let observer: ResizeObserver | undefined;
    let page: PDFPageProxy | undefined;
    let rendering: RenderTask | undefined;
    let textLayer: TextLayer | undefined;

    void pdf.getPage(pageNumber).then((pdfPage) => {
      if (!active) return;
      page = pdfPage;
      const context = canvas.getContext('2d', { alpha: false });
      if (!context) {
        setStatus('error');
        return;
      }
      const original = pdfPage.getViewport({ scale: 1 });
      let previousScale = 0;
      let previousDensity = 0;

      observer = new ResizeObserver(([{ contentRect }]) => {
        if (!active) return;
        const scale = Math.min(contentRect.width / original.width, contentRect.height / original.height);
        if (scale <= 0) return;
        const density = Math.min(window.devicePixelRatio || 1, MAX_BITMAP_EDGE / (scale * Math.max(original.width, original.height)));
        if (scale === previousScale && density === previousDensity) return;
        previousScale = scale;
        previousDensity = density;

        const fitted = pdfPage.getViewport({ scale });
        rendering?.cancel();
        sheet.style.width = `${fitted.width}px`;
        sheet.style.height = `${fitted.height}px`;
        sheet.style.setProperty('--scale-factor', String(scale * fitted.userUnit));
        canvas.width = Math.max(1, Math.round(fitted.width * density));
        canvas.height = Math.max(1, Math.round(fitted.height * density));

        const task = pdfPage.render({
          canvasContext: context,
          viewport: fitted,
          transform: [canvas.width / fitted.width, 0, 0, canvas.height / fitted.height, 0, 0],
        });
        rendering = task;
        void task.promise.then(() => {
          if (!active || rendering !== task) return;
          rendering = undefined;
          setStatus('ready');
        }, () => {
          if (!active || rendering !== task) return;
          rendering = undefined;
          setStatus('error');
        });

        if (textLayer) {
          textLayer.update({ viewport: fitted });
        } else {
          textLayer = new TextLayer({ container: text, viewport: fitted, textContentSource: pdfPage.streamTextContent() });
          void textLayer.render().catch(() => {
            if (active) text.replaceChildren();
          });
        }
      });
      observer.observe(viewport);
    }, () => {
      if (active) setStatus('error');
    });

    return () => {
      active = false;
      observer?.disconnect();
      rendering?.cancel();
      textLayer?.cancel();
      page?.cleanup();
      text.replaceChildren();
      canvas.width = 0;
      canvas.height = 0;
    };
  }, [pdf, pageNumber]);

  return (
    <div className="library-reader__viewport" ref={viewportRef}>
      <div className="library-reader__sheet" ref={sheetRef} hidden={status !== 'ready'} role="group" aria-label={`PDF ${pageNumber}쪽`} data-page-number={pageNumber}>
        <canvas ref={canvasRef} aria-hidden="true" />
        <div className="textLayer" ref={textRef} />
      </div>
      {status !== 'ready' && (
        <p className="library-reader__message" role="status">
          {status === 'loading' ? 'PDF 쪽을 표시하는 중…' : '이 PDF 쪽을 표시하지 못했습니다.'}
        </p>
      )}
    </div>
  );
}

function LibraryReaderDocument({ paper }: { paper: PaperDto }) {
  const paperId = encodeURIComponent(paper.id);
  const [document, setDocument] = useState<PDFDocumentProxy | 'missing' | 'error' | null>(null);
  const [requestedPage, setRequestedPage] = useState(() => readingPage(paper));

  useEffect(() => () => flushReadingPage(paper.id), [paper.id]);

  useEffect(() => {
    if (!paper.hasPdf) return;
    GlobalWorkerOptions.workerSrc = workerUrl;
    const task = getDocument({ url: `/api/papers/${paperId}/pdf`, isEvalSupported: false });
    let active = true;
    void task.promise.then((pdf) => {
      if (active) setDocument(pdf);
    }, (error: unknown) => {
      if (active) setDocument(error instanceof MissingPDFException ? 'missing' : 'error');
    });
    return () => {
      active = false;
      void task.destroy().catch(() => {});
    };
  }, [paper.hasPdf, paperId]);

  const pdf = document && typeof document === 'object' ? document : null;
  const total = pdf?.numPages ?? 0;
  const pageNumber = Math.min(requestedPage, total || paper.pageCount || requestedPage);
  const turn = (direction: -1 | 1) => {
    const next = Math.min(total, Math.max(1, pageNumber + direction));
    if (next === pageNumber) return;
    rememberReadingPage(paper, next);
    setRequestedPage(next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!total || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    turn(event.key === 'ArrowLeft' ? -1 : 1);
  };
  const anchor = pdf ? `#p-${pageNumber}` : '';
  const workspace = `/paper/${paperId}`;
  const analysisState = paper.status.analysisState ?? (paper.status.analysis ? 'complete' : 'none');
  const running = paper.status.analysisRunning ?? (paper.job?.kind === 'analysis' && (paper.job.status === 'queued' || paper.job.status === 'running'));
  const canAnalyze = running || analysisState !== 'none' || (paper.hasPdf && paper.status.blockCount > 0);
  const analysisLabel = running ? '진행 상황 보기' : analysisState === 'complete' ? '분석 결과 보기' : analysisState === 'partial' ? '부분 분석 보기' : '심층 분석 열기';

  return (
    <section className="library-reader" aria-label="PDF 미리보기" onKeyDown={onKeyDown}>
      <header className="library-reader__header">
        <div>
          <span className="library-reader__caption">PDF 미리보기</span>
          <h2 className="library-reader__title">{paper.title}</h2>
        </div>
        <div className="library-reader__tools">
          {pdf && (
            <div className="library-reader__pager" role="group" aria-label="PDF 쪽 이동">
              <button type="button" className="library-reader__action" aria-label="이전 쪽" title="이전 쪽" aria-disabled={pageNumber === 1} onClick={() => turn(-1)}>
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
              <span className="library-reader__location" role="status" data-testid="library-page-indicator">
                <span aria-hidden="true">{pageNumber} / {total}</span>
                <span className="sr-only">{pageNumber}쪽, 전체 {total}쪽</span>
              </span>
              <button type="button" className="library-reader__action" aria-label="다음 쪽" title="다음 쪽" aria-disabled={pageNumber === total} onClick={() => turn(1)}>
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </div>
          )}
          <div className="library-reader__commands">
            <Link href={`${workspace}?view=read${anchor}`} className="library-reader__link">
              <BookOpen size={16} aria-hidden="true" />{paper.hasPdf ? '원문 읽기' : 'PDF 추가'}
            </Link>
            {canAnalyze && (
              <Link href={`${workspace}?view=analysis${anchor}`} className="library-reader__link library-reader__link--primary">
                <FileSearch size={16} aria-hidden="true" />{analysisLabel}
              </Link>
            )}
          </div>
        </div>
        {!canAnalyze && paper.hasPdf && (
          <p className="library-reader__caption" role="status">{paper.job?.kind === 'import' && (paper.job.status === 'running' || paper.job.status === 'queued') ? 'PDF의 텍스트를 준비하는 중입니다.' : '원문은 읽을 수 있습니다. 새 분석에는 텍스트가 있는 PDF가 필요합니다.'}</p>
        )}
      </header>
      <div className="library-reader__well" role="group" aria-label="PDF 내용" tabIndex={pdf ? 0 : undefined} aria-keyshortcuts={pdf ? 'ArrowLeft ArrowRight' : undefined}>
        {pdf ? <LibraryPdfPage key={pageNumber} pdf={pdf} pageNumber={pageNumber} /> : (
          <p className="library-reader__message" role="status">
            {!paper.hasPdf || document === 'missing' ? '첨부된 PDF가 없습니다.' : document === 'error' ? 'PDF를 열지 못했습니다.' : 'PDF 불러오는 중…'}
          </p>
        )}
      </div>
    </section>
  );
}

export function LibraryReader({ paper }: { paper: PaperDto }) {
  // Replacing the document unmounts its canvas and text together, before any new PDF can draw.
  return <LibraryReaderDocument key={`${paper.id}:${paper.hasPdf}`} paper={paper} />;
}
