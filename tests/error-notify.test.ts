import { describe, it, expect, afterEach, vi } from 'vitest';
import { notifyError } from '../src/error-notify.js';
import { startFakeNiuse } from './fake-niuse.js';

const TOKEN = 'test-notify-token-0123456789abcdef';
const NOTICE = { key: 'schedule:sch_x', title: '定期ジョブ「X」が失敗しました', body: 'boom' };

describe('notifyError は失敗を Niuse へ warn のカードとして知らせる', () => {
  let niuse: Awaited<ReturnType<typeof startFakeNiuse>> | undefined;

  async function useNiuse(status = 200, token = TOKEN) {
    niuse = await startFakeNiuse(status);
    vi.stubEnv('NIUSE_NOTIFY_URL', niuse.url);
    vi.stubEnv('NIUSE_NOTIFY_TOKEN', token);
    return niuse;
  }

  function loggedErrors(spy: ReturnType<typeof vi.spyOn>): string {
    return spy.mock.calls.flat().map(String).join(' ');
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await niuse?.close();
    niuse = undefined;
  });

  it('鍵を Bearer で付け、topic xangi・warn のカードを1件送る', async () => {
    const hub = await useNiuse();

    await notifyError(NOTICE);

    expect(hub.requests).toEqual([
      {
        method: 'POST',
        path: '/notify',
        authorization: `Bearer ${TOKEN}`,
        contentType: 'application/json',
        body: { topic: 'xangi', severity: 'warn', ...NOTICE },
      },
    ]);
  });

  it('長い題と本文を Niuse の上限（題は改行なしの120字、本文は4000字）に収める', async () => {
    const hub = await useNiuse();

    await notifyError({ key: 'k', title: `一行目\n${'あ'.repeat(200)}`, body: 'い'.repeat(5000) });

    const { title, body } = hub.requests[0].body as { title: string; body: string };
    expect(title).not.toContain('\n');
    expect(title.length).toBeLessThanOrEqual(120);
    expect(title.startsWith('一行目 あ')).toBe(true);
    expect(body.length).toBeLessThanOrEqual(4000);
    expect(body.endsWith('…')).toBe(true);
  });

  it('鍵が無ければ送らず、例外を投げずに [error-notify] をログに残す', async () => {
    const hub = await useNiuse(200, '');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(notifyError(NOTICE)).resolves.toBeUndefined();

    expect(hub.requests).toEqual([]);
    expect(loggedErrors(errors)).toContain('[error-notify]');
    expect(loggedErrors(errors)).toContain('NIUSE_NOTIFY_TOKEN');
  });

  it.each([400, 401, 503])(
    'Niuse が %i を返しても例外を投げず、状態をログに残す',
    async (status) => {
      await useNiuse(status);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(notifyError(NOTICE)).resolves.toBeUndefined();

      expect(loggedErrors(errors)).toContain('[error-notify]');
      expect(loggedErrors(errors)).toContain(String(status));
    }
  );

  it('Niuse に届かなくても例外を投げず、ログに残す', async () => {
    const hub = await useNiuse();
    await hub.close();
    niuse = undefined;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(notifyError(NOTICE)).resolves.toBeUndefined();

    expect(loggedErrors(errors)).toContain('[error-notify]');
  });

  it('ログに鍵の値を書かない', async () => {
    await useNiuse(401);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await notifyError(NOTICE);

    expect(loggedErrors(errors)).not.toContain(TOKEN);
  });
});
