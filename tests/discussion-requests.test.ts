import { describe, expect, it } from 'vitest';
import { discussionRequests, initialDiscussion, type DiscussionAction } from '../src/web/state/discussionRequests';

const run = (...actions: DiscussionAction[]) => actions.reduce(discussionRequests, initialDiscussion);

const first = { action: 'ask', question: 'What is an index?', quote: 'Archive inventory', page: 2 } as const;
const second = { action: 'figure', imageDataUrl: 'data:image/png;base64,example', page: 3 } as const;

describe('discussion requests', () => {
  it('keeps selections made before the thread list in order and delivers them to one newly created thread', () => {
    const state = run(
      { type: 'enqueue', nonce: 1, ask: first },
      { type: 'enqueue', nonce: 2, ask: second },
      { type: 'select', id: null },
      { type: 'start', nonce: 1 },
      { type: 'select', id: 'new-thread', fromDraft: true },
      { type: 'select', id: 'another-thread' },
      { type: 'finish', nonce: 1, error: null },
    );
    expect(state.entries).toEqual([{ nonce: 2, ask: second, destination: 'new-thread', status: 'queued' }]);
  });

  it('retries the original quote and target without overtaking other submitted questions', () => {
    const state = run(
      { type: 'select', id: 'earlier-thread' },
      { type: 'enqueue', nonce: 1, ask: first },
      { type: 'start', nonce: 1 },
      { type: 'select', id: 'current-thread' },
      { type: 'enqueue', nonce: 2, ask: second },
      { type: 'finish', nonce: 1, error: 'Connection lost' },
    );
    expect(state.entries[0]).toMatchObject({ status: 'failed', error: 'Connection lost', ask: first, destination: 'earlier-thread' });
    const retried = discussionRequests(state, { type: 'retry', nonce: 1 });
    expect(retried.entries).toEqual([
      { nonce: 2, ask: second, destination: 'current-thread', status: 'queued' },
      { nonce: 1, ask: first, destination: 'earlier-thread', status: 'queued' },
    ]);
  });

  it('does not let a click on a queued row discard a request whose generation already started', () => {
    const state = run(
      { type: 'enqueue', nonce: 1, ask: first },
      { type: 'enqueue', nonce: 2, ask: second },
      { type: 'select', id: 'thread' },
      { type: 'start', nonce: 1 },
      { type: 'dismiss', nonce: 1 },
      { type: 'dismiss', nonce: 2 },
    );
    expect(state.entries).toEqual([{ nonce: 1, ask: first, destination: 'thread', status: 'sending' }]);
  });
});
