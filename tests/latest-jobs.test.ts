import { afterAll, expect, it, vi } from 'vitest';
import type * as Config from '../src/server/config';

vi.mock('../src/server/config', async (load) => {
  const config = await load<typeof Config>();
  return { ...config, PATHS: { ...config.PATHS, db: ':memory:' } };
});

import { db } from '../src/server/db';
import { latestJobs } from '../src/server/jobs';

afterAll(() => db.close());

it('shows just the current attempt for each task even when a retry starts in the same millisecond', () => {
  const at = '2026-01-01T00:00:00.000Z';
  const paper = db.prepare('INSERT INTO papers(id,title,created_at,updated_at) VALUES(?,?,?,?)');
  paper.run('atlas', 'Atlas', at, at);
  paper.run('index', 'Index', at, at);
  const job = db.prepare('INSERT INTO jobs(id,paper_id,kind,status,progress,created_at,updated_at) VALUES(?,?,?,?,0,?,?)');
  job.run('first', 'atlas', 'analysis', 'error', at, at);
  job.run('summary', 'atlas', 'summary', 'done', at, at);
  job.run('retry', 'atlas', 'analysis', 'running', at, at);
  job.run('other', 'index', 'analysis', 'done', at, at);
  expect(latestJobs('atlas').map(({ id, status }) => [id, status])).toEqual([['retry', 'running'], ['summary', 'done']]);
});
