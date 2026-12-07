import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError } from '../src/web/api';

afterEach(() => vi.unstubAllGlobals());

describe('JSON API failures', () => {
  it('exposes the HTTP status even when response messages are identical', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ error: '아직 없습니다' }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: '아직 없습니다' }, { status: 503 })));

    const absent = await api('/api/papers/p/artifacts/mindmap').catch((error: unknown) => error);
    const failed = await api('/api/papers/p/artifacts/mindmap').catch((error: unknown) => error);
    expect(absent).toBeInstanceOf(ApiError);
    expect(absent).toMatchObject({ status: 404, message: '아직 없습니다' });
    expect(failed).toBeInstanceOf(ApiError);
    expect(failed).toMatchObject({ status: 503, message: '아직 없습니다' });
  });

  it('preserves non-JSON HTTP errors and does not label transport failures as HTTP responses', async () => {
    const disconnected = new TypeError('Failed to fetch');
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('<h1>Bad Gateway</h1>', { status: 502 }))
      .mockRejectedValueOnce(disconnected));

    await expect(api('/api/papers/p/jobs')).rejects.toMatchObject({ status: 502, message: '요청 실패 (502)' });
    await expect(api('/api/papers/p/jobs')).rejects.toBe(disconnected);
  });
});
