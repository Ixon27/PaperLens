import { afterEach, expect, it, vi } from 'vitest';
import { entryReadingPage, forgetReadingPage, readingPage, rememberReadingPage } from '../src/web/state/readingPosition';

const savedPaper = { id: 'paper/one', lastReadPage: 7 };

function receivedPage(init?: RequestInit) {
  const body: { page: number } = JSON.parse(init?.body as string);
  return body.page;
}

afterEach(() => {
  forgetReadingPage(savedPaper.id);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('honors explicit first-page and quoted links without treating invalid anchors as page one', () => {
  const start = (href: string) => entryReadingPage(href, 9) ?? readingPage(savedPaper);
  expect(start('#p-1')).toBe(1);
  expect(start('#p-2~quoted%20text')).toBe(2);
  expect(start('#p-0')).toBe(7);
  expect(start('#p-20')).toBe(7);
  expect(start('#p-3~%')).toBe(7);
  expect(start('')).toBe(7);
});

it('collapses fast page changes into a single last-page write, including page one', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn((_path: string, _init?: RequestInit) => Promise.resolve(Response.json({})));
  vi.stubGlobal('fetch', fetch);
  rememberReadingPage(savedPaper, 6);
  rememberReadingPage(savedPaper, 4);
  rememberReadingPage(savedPaper, 1);
  expect(readingPage(savedPaper)).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(450);
  expect(fetch.mock.calls.map(([path, init]) => [path, receivedPage(init)])).toEqual([
    ['/api/papers/paper%2Fone/reading-position', 1],
  ]);
});

it('drains the newest page before native shutdown, even when a preview write is still in flight', async () => {
  vi.useFakeTimers();
  vi.resetModules();
  const renderer = new EventTarget() as EventTarget & { __paperLensFlushReadingPosition(): Promise<void> };
  vi.stubGlobal('window', renderer);
  vi.stubGlobal('document', new EventTarget());
  const writes: number[] = [];
  const ack: Array<(response: Response) => void> = [];
  vi.stubGlobal('fetch', (_path: string, init: RequestInit) => {
    writes.push(receivedPage(init));
    const pending = Promise.withResolvers<Response>();
    ack.push(pending.resolve);
    return pending.promise;
  });
  // Load a fresh renderer module after installing the window it registers shutdown on.
  const position = await import('../src/web/state/readingPosition');
  try {
    position.rememberReadingPage(savedPaper, 5);
    const closing = renderer.__paperLensFlushReadingPosition();
    expect(writes).toEqual([5]);
    position.rememberReadingPage(savedPaper, 1);
    const closingAgain = renderer.__paperLensFlushReadingPosition();
    const finished = vi.fn();
    void closing.then(finished);
    expect(writes).toEqual([5]);
    ack.shift()!(Response.json({ page: 5 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(writes).toEqual([5, 1]);
    expect(finished).not.toHaveBeenCalled();
    ack.shift()!(Response.json({ page: 1 }));
    await Promise.all([closing, closingAgain]);
    expect(position.readingPage(savedPaper)).toBe(1);
  } finally {
    position.forgetReadingPage(savedPaper.id);
  }
});
