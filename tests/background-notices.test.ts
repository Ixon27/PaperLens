import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../src/server/db';
import { cancelJob, startJob, subscribeJob, type JobCtx } from '../src/server/jobs';
import { createBackgroundNotices, type BackgroundResultTarget } from '../src/web/state/backgroundNotices';
import type { JobKind } from '../src/web/types';

vi.mock('../src/server/config', () => ({ PATHS: { db: ':memory:' } }));

const observeServerJob: Parameters<typeof createBackgroundNotices>[0] = (jobId, notify) => {
  const subscription = subscribeJob(jobId, ({ event, data }) => notify(event, data));
  return () => subscription?.unsubscribe();
};
const analysis = { kind: 'tool', tool: 'analysis' } as const;
const figure = { kind: 'figure', anchor: 'caption-4' } as const;
const comparison = { kind: 'comparison', comparisonId: 'saved-comparison' } as const;

beforeAll(() => {
  const insert = db.prepare('INSERT INTO papers(id,title,created_at,updated_at) VALUES(?,?,?,?)');
  for (const id of ['atlas', 'catalog', 'gazette']) insert.run(id, id, '2026-12-01', '2026-12-01');
});

function pausedJob(kind: JobKind, paperId: string | null, key?: string) {
  const gate = Promise.withResolvers<void>();
  let context!: JobCtx;
  const jobId = startJob(paperId, kind, async (ctx) => {
    context = ctx;
    await gate.promise;
  }, key);
  const terminal = Promise.withResolvers<void>();
  subscribeJob(jobId, ({ event }) => {
    if (event === 'done' || event === 'error') terminal.resolve();
  });
  return { jobId, context, complete: gate.resolve, fail: gate.reject, ended: terminal.promise };
}

describe('per-paper completion notices', () => {
  it('keeps the other completed result when one of two notices is opened', async () => {
    const store = createBackgroundNotices(observeServerJob, () => true);
    const jobs = (['keywords', 'summary'] as const).map((tool) => {
      const job = pausedJob(tool, 'atlas');
      store.track({ jobId: job.jobId, paperIds: ['atlas'], target: { kind: 'tool', tool } });
      job.complete();
      return job;
    });
    await Promise.all(jobs.map((job) => job.ended));
    const notices = store.forPaper('atlas');
    expect(notices).toHaveLength(2);
    store.acknowledge(notices.find(({ jobId }) => jobId === jobs[1].jobId)!);
    expect(store.forPaper('atlas')).toMatchObject([{ jobId: jobs[0].jobId, target: { tool: 'keywords' } }]);
  });
  it('returns an inactive figure failure to the exact paper, job and caption after its UI detaches', async () => {
    const store = createBackgroundNotices(observeServerJob, () => true);
    const job = pausedJob('figure', 'atlas', figure.anchor);
    const leaveAtlas = store.markVisible(figure, 'atlas');
    const listener = vi.fn();
    store.track({ jobId: job.jobId, paperIds: ['atlas'], target: figure });
    const detach = store.observeJob(job.jobId, listener);
    detach();
    leaveAtlas();
    const leaveCatalog = store.markVisible(figure, 'catalog');
    const logging = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      job.fail(new Error('Fixture document could not be read'));
      await job.ended;
      expect(listener.mock.calls.map(([event]) => event)).toEqual(['snapshot']);
      expect(store.forPaper('atlas')).toEqual([{ jobId: job.jobId, paperIds: ['atlas'], target: figure, status: 'error' }]);
      expect(store.forPaper('catalog')).toEqual([]);
    } finally {
      logging.mockRestore();
      leaveCatalog();
    }
  });

  it('opens an exact comparison once across participating papers and ignores historical terminal replay', async () => {
    const store = createBackgroundNotices(observeServerJob, () => true);
    const job = pausedJob('comparison', null);
    const signal = { jobId: job.jobId, paperIds: ['atlas', 'catalog'], target: comparison };
    const closeDialog = store.markVisible(comparison);
    store.track(signal);
    closeDialog();
    const closeOtherDialog = store.markVisible({ kind: 'comparison', comparisonId: 'other-comparison' });
    job.complete();
    await job.ended;
    const notice = { ...signal, status: 'done' } as const;
    expect(store.forPaper('atlas')).toEqual([notice]);
    expect(store.forPaper('catalog')).toEqual([notice]);
    expect(store.forPaper('gazette')).toEqual([]);
    store.acknowledge(store.forPaper('catalog')[0]);
    store.track({ ...signal, active: true });
    expect(store.forPaper('atlas')).toEqual([]);
    expect(store.forPaper('catalog')).toEqual([]);
    closeOtherDialog();

    const reopened = createBackgroundNotices(observeServerJob, () => true);
    reopened.track(signal);
    expect(reopened.forPaper('atlas')).toEqual([]);
  });

  it('does not announce a visible or cancelled job, even after leaving the result', async () => {
    const store = createBackgroundNotices(observeServerJob, () => true);
    const visibleJob = pausedJob('analysis', 'atlas');
    const leave = store.markVisible(analysis, 'atlas');
    store.track({ jobId: visibleJob.jobId, paperIds: ['atlas'], target: analysis });
    visibleJob.complete();
    await visibleJob.ended;
    leave();
    const cancelled = pausedJob('analysis', 'atlas');
    store.track({ jobId: cancelled.jobId, paperIds: ['atlas'], target: analysis });
    cancelJob(cancelled.jobId);
    cancelled.complete();
    await cancelled.ended;
    expect(store.forPaper('atlas')).toEqual([]);
  });

  it('keeps active progress for a reopened pane and notifies when the entire window is hidden', async () => {
    let visible = true;
    const store = createBackgroundNotices(observeServerJob, () => visible);
    const tool: BackgroundResultTarget = { kind: 'tool', tool: 'translation' };
    const job = pausedJob('translation', 'atlas');
    store.track({ jobId: job.jobId, paperIds: ['atlas'], target: tool });
    job.context.progress(0.5, 'Reading page 2');
    job.context.setText('Page 1.');
    job.context.delta(' Page 2.');
    const listener = vi.fn();
    const detach = store.observeJob(job.jobId, listener);
    expect(listener).toHaveBeenCalledWith('snapshot', expect.objectContaining({ progress: 0.5, text: 'Page 1. Page 2.' }));
    const leave = store.markVisible(tool, 'atlas');
    visible = false;
    job.complete();
    await job.ended;
    expect(store.forPaper('atlas')).toMatchObject([{ jobId: job.jobId, status: 'done', target: tool }]);
    detach();
    leave();
  });
});
