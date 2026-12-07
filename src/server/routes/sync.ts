import { Hono } from 'hono';
import { HttpError } from '../http-error';
import { conflictContent, conflictPage } from '../sync/conflicts';
import { connectGoogle, disconnectGoogle, syncAvailable, syncNow, syncStatus } from '../sync/service';

export const sync = new Hono();

function desktopOnly() {
  if (!syncAvailable()) throw new HttpError(403, '기기 간 동기화는 데스크톱 앱에서만 쓸 수 있습니다');
}

function conflictNumber(value: string, minimum: number): number {
  const number = Number(value);
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(number) || number < minimum) {
    throw new HttpError(400, '동기화 기록을 조회할 위치가 올바르지 않습니다');
  }
  return number;
}

sync.get('/sync/status', async (c) => c.json(await syncStatus()));
sync.get('/sync/conflicts', (c) => {
  desktopOnly();
  const before = c.req.query('before');
  c.header('Cache-Control', 'no-store');
  return c.json(conflictPage(before === undefined ? null : conflictNumber(before, 1)));
});
sync.get('/sync/conflicts/:id', (c) => {
  desktopOnly();
  const id = conflictNumber(c.req.param('id'), 1);
  const offset = conflictNumber(c.req.query('offset') ?? '0', 0);
  c.header('Cache-Control', 'no-store');
  return c.json(conflictContent(id, offset));
});
sync.post('/sync/connect', async (c) => {
  desktopOnly();
  return c.json(await connectGoogle());
});
sync.post('/sync/disconnect', async (c) => {
  desktopOnly();
  await disconnectGoogle();
  return c.json(await syncStatus());
});
sync.post('/sync/now', async (c) => {
  desktopOnly();
  void syncNow();
  return c.json(await syncStatus());
});
