import { setImmediate } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { changedNote, createPaperEdits } from '../src/web/state/paperEdits';
import { createPaperHistory } from '../src/web/state/paperHistory';

function browser(initial: string, guard: Parameters<typeof createPaperHistory>[1]) {
  const location = new URL(initial, 'http://example.test');
  const entries: { href: string; state: unknown }[] = [{ href: location.href, state: null }];
  const traversals: number[] = [];
  let index = 0;
  const history = {
    get state() { return entries[index].state; },
    replaceState(state: unknown, _title: string, href?: string | URL | null) {
      if (href) location.href = new URL(href, location).href;
      entries[index] = { href: location.href, state };
    },
    pushState(state: unknown, title: string, href?: string | URL | null) {
      entries.length = ++index;
      this.replaceState(state, title, href);
    },
    go(delta: number) { traversals.push(delta); },
  };
  const router = createPaperHistory({ location: location as unknown as Location, history: history as History }, guard);
  router.start();
  return {
    router, location, traversals, entries,
    traverse(delta = traversals.shift()!) {
      location.href = entries[index += delta].href;
      return router.pop();
    },
  };
}

it('protects changed text or color, not an opened editor or a value changed back to its saved content', () => {
  const saved = { note: 'saved note', color: 'yellow' } as const;
  expect(changedNote(saved, {})).toBeNull();
  expect(changedNote(saved, { note: ' saved note ', color: 'yellow' })).toBeNull();
  expect(changedNote(saved, { note: '' })).toEqual({ note: null });
  expect(changedNote(saved, { color: 'green' })).toEqual({ color: 'green' });
});

it('saves multiple dirty notes independently, retaining only the failed draft for a retry', async () => {
  const edits = createPaperEdits();
  const store = { a: 'original A', b: 'original B' };
  let failB = true;
  const writeA = vi.fn(async () => {
    store.a = 'changed A';
    edits.clearNote('a');
  });
  const writeB = vi.fn(async () => {
    if (failB) throw new Error('temporary write failure');
    store.b = 'changed B';
    edits.clearNote('b');
  });
  edits.registerNote('a', { save: writeA, discard: async () => edits.clearNote('a') });
  edits.registerNote('b', { save: writeB, discard: async () => edits.clearNote('b') });
  expect(await edits.settleNotes('save')).toBe(1);
  expect(store).toEqual({ a: 'changed A', b: 'original B' });
  expect(edits.noteCount).toBe(1);
  failB = false;
  expect(await edits.settleNotes('save')).toBe(0);
  expect(store).toEqual({ a: 'changed A', b: 'changed B' });
  expect(writeA).toHaveBeenCalledTimes(1);
});

it('a discarded draft is never persisted', async () => {
  const edits = createPaperEdits();
  const save = vi.fn(async () => {});
  edits.registerNote('a', { save, discard: async () => edits.clearNote('a') });
  await edits.settleNotes('discard');
  expect(save).not.toHaveBeenCalled();
  expect(edits.hasWork).toBe(false);
});

it('keeps the exact pending comparison destination and return entry without rewriting history on cancellation', async () => {
  const request = vi.fn<() => boolean | Promise<boolean>>();
  const { router, location, entries, traverse } = browser('/paper/atlas', { hasWork: () => true, request });
  const openEvidence = () => {
    router.navigate('/?q=optics&comparison=local-result', { replace: true });
    router.navigate('/paper/boron?sourceBlock=10#page=3');
  };
  request.mockReturnValueOnce(false);
  openEvidence();
  await setImmediate();
  expect(location.pathname).toBe('/paper/atlas');
  expect(entries).toHaveLength(1);

  request.mockReturnValueOnce(true);
  openEvidence();
  await setImmediate();
  expect(`${location.pathname}${location.search}${location.hash}`).toBe('/paper/boron?sourceBlock=10#page=3');
  request.mockReturnValueOnce(true);
  traverse(-1);
  traverse(); // restore to the evidence entry before replaying Back
  await setImmediate();
  traverse();
  expect(`${router.pathname()}${router.search()}`).toBe('/?q=optics&comparison=local-result');
});

it('a same-paper deep link keeps dirty notes without asking, even with a comparison return entry', async () => {
  const request = vi.fn(() => false);
  const { router, location } = browser('/paper/atlas', { hasWork: () => true, request });
  router.navigate('/?comparison=result', { replace: true });
  router.navigate('/paper/atlas?sourceBlock=2#page=1');
  await setImmediate();
  expect(request).not.toHaveBeenCalled();
  expect(`${router.pathname()}${router.search()}${location.hash}`).toBe('/paper/atlas?sourceBlock=2#page=1');
});

it('restores Back on stay and traverses the same entry on leave without duplicating history', async () => {
  let dirty = false;
  const request = vi.fn<() => Promise<boolean>>();
  const { router, location, entries, traverse, traversals } = browser('/?q=optics', { hasWork: () => dirty, request });
  router.navigate('/paper/atlas#page=4');
  await setImmediate();
  dirty = true;

  const stay = Promise.withResolvers<boolean>();
  request.mockReturnValueOnce(stay.promise);
  traverse(-1);
  expect(router.pathname()).toBe('/paper/atlas');
  traverse();
  expect(location.hash).toBe('#page=4');
  stay.resolve(false);
  await setImmediate();
  expect(traversals).toEqual([]);
  expect(router.pathname()).toBe('/paper/atlas');

  const leave = Promise.withResolvers<boolean>();
  request.mockReturnValueOnce(leave.promise);
  traverse(-1);
  traverse();
  leave.resolve(true);
  await setImmediate();
  traverse();
  expect(`${router.pathname()}${router.search()}`).toBe('/?q=optics');
  traverse(1);
  expect(location.hash).toBe('#page=4');
  expect(entries).toHaveLength(2);
});
