import { useEffect, useState } from 'react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentLoadingTask, type PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { ApiError } from '../api';

export function usePdfDocument(paperId: string | null) {
  const [result, setResult] = useState<{ paperId: string; value: PDFDocumentProxy | Error } | null>(null);

  useEffect(() => {
    if (!paperId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let task: PDFDocumentLoadingTask | undefined;
    // The local PDF endpoint returns the whole file. Own its request separately so
    // leaving during download can abort it without interrupting PDF.js worker setup.
    const load = async () => {
      const response = await fetch(`/api/papers/${encodeURIComponent(paperId)}/pdf`, { signal });
      if (!response.ok) throw new ApiError(response.status, response.status === 404 ? 'PDF가 없습니다.' : `PDF 요청 실패 (${response.status})`);
      const data = await response.arrayBuffer();
      signal.throwIfAborted();
      GlobalWorkerOptions.workerSrc = workerUrl;
      task = getDocument({ data, isEvalSupported: false });
      const pdf = await task.promise;
      if (!signal.aborted) setResult({ paperId, value: pdf });
    };
    void load().catch((error: unknown) => {
      if (!signal.aborted) setResult({ paperId, value: error instanceof Error ? error : new Error(String(error)) });
    });

    return () => {
      controller.abort();
      const loading = task;
      if (!loading) return;
      // Destroying during startup races PDF.js's worker-side setup error handler.
      // Let setup settle and page effects cancel their work before terminating it once.
      const destroy = loading.destroy.bind(loading);
      void loading.promise.then(destroy, destroy).catch((error: unknown) => console.error('PDF 문서를 정리하지 못했습니다.', error));
    };
  }, [paperId]);

  return result?.paperId === paperId ? result.value : null;
}
