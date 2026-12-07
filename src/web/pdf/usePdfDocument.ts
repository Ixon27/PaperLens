import { useEffect, useMemo, useState } from 'react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentLoadingTask, type PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { ApiError } from '../api';

export function usePdfDocument(paperId: string | null, attempt = 0) {
  const request = useMemo(() => ({ paperId, attempt }), [paperId, attempt]);
  const [result, setResult] = useState<{ request: typeof request; value: PDFDocumentProxy | Error } | null>(null);
  useEffect(() => {
    if (!request.paperId) return;
    return loadPdfDocument(request.paperId, (value) => setResult({ request, value }));
  }, [request]);
  return result?.request === request ? result.value : null;
}

export function loadPdfDocument(paperId: string, onResult: (value: PDFDocumentProxy | Error) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let task: PDFDocumentLoadingTask | undefined;
  // Own the local file request separately so it can stop before PDF.js worker setup starts.
  const load = async () => {
    const response = await fetch(`/api/papers/${encodeURIComponent(paperId)}/pdf`, { signal });
    if (!response.ok) throw new ApiError(response.status, response.status === 404 ? 'PDF가 없습니다.' : `PDF 요청 실패 (${response.status})`);
    const data = await response.arrayBuffer();
    signal.throwIfAborted();
    GlobalWorkerOptions.workerSrc = workerUrl;
    task = getDocument({ data, isEvalSupported: false });
    const pdf = await task.promise;
    if (!signal.aborted) onResult(pdf);
  };
  void load().catch((error: unknown) => {
    if (!signal.aborted) onResult(error instanceof Error ? error : new Error(String(error)));
  });

  return () => {
    controller.abort();
    const loading = task;
    if (!loading) return;
    // Let startup settle and page effects cancel work before terminating the worker.
    const destroy = loading.destroy.bind(loading);
    void loading.promise.then(destroy, destroy).catch((error: unknown) => console.error('PDF 문서를 정리하지 못했습니다.', error));
  };
}
