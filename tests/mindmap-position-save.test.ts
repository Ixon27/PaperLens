import { afterEach, expect, it, vi } from 'vitest';
import { createDebouncedWrite } from '../src/web/state/debouncedWrite';
import { createPaperEdits } from '../src/web/state/paperEdits';

afterEach(() => vi.useRealTimers());

it('flushes the last drag before departure inside the debounce window without creating a note draft', async () => {
  vi.useFakeTimers();
  const put = vi.fn(async (_position: number) => {});
  const writes = createDebouncedWrite(put, vi.fn());
  const edits = createPaperEdits();
  edits.registerLayout(writes);
  writes.schedule(11);
  await vi.advanceTimersByTimeAsync(200);
  writes.schedule(27);
  expect(edits.noteCount).toBe(0);
  await edits.flushLayout();
  await vi.advanceTimersByTimeAsync(500);
  expect(put.mock.calls).toEqual([[27]]);
});

it('waits for an autosave already sent before flushing the final drag, so it cannot overwrite newer positions', async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<void>();
  const put = vi.fn((position: number) => position === 11 ? first.promise : Promise.resolve());
  const writes = createDebouncedWrite(put, vi.fn());
  writes.schedule(11);
  await vi.advanceTimersByTimeAsync(500);
  writes.schedule(27);
  const leaving = writes.flush();
  expect(put.mock.calls).toEqual([[11]]);
  first.resolve();
  await leaving;
  expect(put.mock.calls).toEqual([[11], [27]]);
});

it('retains the last drag after a write failure and persists it on the next leave attempt', async () => {
  vi.useFakeTimers();
  const put = vi.fn(async (_position: number) => {});
  put.mockRejectedValueOnce(new Error('temporary write failure'));
  const writes = createDebouncedWrite(put, vi.fn());
  writes.schedule(27);
  await expect(writes.flush()).rejects.toThrow('temporary write failure');
  await writes.flush();
  expect(put.mock.calls).toEqual([[27], [27]]);
});

it('a failed earlier write does not stop departure when a later timed write and the exit flush are both waiting on it', async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<void>();
  const put = vi.fn((position: number) => position === 11 ? first.promise : Promise.resolve());
  const writes = createDebouncedWrite(put, vi.fn());
  writes.schedule(11);
  await vi.advanceTimersByTimeAsync(500);
  writes.schedule(27);
  await vi.advanceTimersByTimeAsync(500);
  const leaving = writes.flush();
  first.reject(new Error('older write failed'));
  await leaving;
  expect(put.mock.calls).toEqual([[11], [27]]);
});

it('an earlier drag cannot restore positions after auto arrange has cleared them', async () => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<void>();
  const put = vi.fn((positions: Record<string, number>) => positions.root ? first.promise : Promise.resolve());
  const writes = createDebouncedWrite(put, vi.fn());
  writes.schedule({ root: 11 });
  await vi.advanceTimersByTimeAsync(500);
  writes.schedule({ root: 27 });
  const arranging = writes.replace({});
  expect(put.mock.calls).toEqual([[{ root: 11 }]]);
  first.resolve();
  await arranging;
  await vi.advanceTimersByTimeAsync(500);
  expect(put.mock.calls).toEqual([[{ root: 11 }], [{}]]);
});
