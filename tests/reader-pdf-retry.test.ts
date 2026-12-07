import { afterEach, expect, it, vi } from 'vitest';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { loadPdfDocument } from '../src/web/pdf/usePdfDocument';

const { getDocument } = vi.hoisted(() => ({ getDocument: vi.fn() }));
vi.mock('pdfjs-dist', () => ({ getDocument, GlobalWorkerOptions: {} }));
vi.mock('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '/pdf-worker.mjs' }));

function task() {
  const setup = Promise.withResolvers<PDFDocumentProxy>();
  const started = Promise.withResolvers<void>();
  const destroy = vi.fn(async () => {});
  getDocument.mockImplementationOnce(() => {
    started.resolve();
    return { promise: setup.promise, destroy };
  });
  return { ...setup, started: started.promise, destroy };
}

function localFile() {
  const fetch = vi.fn(async (_path: string, _init: RequestInit) => new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46])));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

afterEach(() => {
  getDocument.mockReset();
  vi.unstubAllGlobals();
});

it('reopens the same encoded document after a worker failure and disposes the failed task', async () => {
  const fetch = localFile();
  const firstTask = task();
  const failed = Promise.withResolvers<PDFDocumentProxy | Error>();
  const disposeFirst = loadPdfDocument('paper/one', failed.resolve);
  await firstTask.started;
  const error = new Error('Worker could not decode PDF');
  firstTask.reject(error);
  expect(await failed.promise).toBe(error);

  disposeFirst();
  const retryTask = task();
  const reopened = Promise.withResolvers<PDFDocumentProxy | Error>();
  const disposeRetry = loadPdfDocument('paper/one', reopened.resolve);
  try {
    await retryTask.started;
    const pdf = { numPages: 7 } as PDFDocumentProxy;
    retryTask.resolve(pdf);
    expect(await reopened.promise).toBe(pdf);
    expect(firstTask.destroy).toHaveBeenCalledTimes(1);
    expect(retryTask.destroy).not.toHaveBeenCalled();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/papers/paper%2Fone/pdf', '/api/papers/paper%2Fone/pdf',
    ]);
  } finally {
    disposeRetry();
  }
  await Promise.resolve();
  expect(retryTask.destroy).toHaveBeenCalledTimes(1);
});

it('does not publish a worker result that arrives after the reader changes documents', async () => {
  const fetch = localFile();
  const staleTask = task();
  const stale = vi.fn();
  const disposeStale = loadPdfDocument('first', stale);
  await staleTask.started;
  disposeStale();
  expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);

  const nextTask = task();
  const next = Promise.withResolvers<PDFDocumentProxy | Error>();
  const disposeNext = loadPdfDocument('second', next.resolve);
  try {
    await nextTask.started;
    const pdf = { numPages: 2 } as PDFDocumentProxy;
    nextTask.resolve(pdf);
    expect(await next.promise).toBe(pdf);
    staleTask.resolve({ numPages: 9 } as PDFDocumentProxy);
    await staleTask.promise;
    expect(stale).not.toHaveBeenCalled();
    expect(staleTask.destroy).toHaveBeenCalledTimes(1);
    expect(nextTask.destroy).not.toHaveBeenCalled();
  } finally {
    disposeNext();
  }
});
