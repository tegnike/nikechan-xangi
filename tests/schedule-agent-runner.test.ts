import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { Client } from 'discord.js';
import type { AgentRunner } from '../src/agent-runner.js';
import type { Config } from '../src/config.js';
import { createDiscordScheduleAgentRunner } from '../src/schedule-agent-runner.js';
import { Scheduler, type Schedule } from '../src/scheduler.js';
import { initSessions } from '../src/sessions.js';
import { startFakeNiuse } from './fake-niuse.js';

const JOB_CHANNEL = 'cron';
const REPLY = '全ウィンドウ処理済みです。';

interface Post {
  channelId: string;
  content: unknown;
}

/** ジョブのチャンネルだけを持つDiscordの偽物。送られたものを posts に残す */
function createFakeDiscord() {
  const posts: Post[] = [];
  const threads: string[] = [];
  const jobChannel = {
    send: async (content: unknown) => {
      posts.push({ channelId: JOB_CHANNEL, content });
    },
    threads: {
      create: async ({ name }: { name: string }) => {
        const id = `thread-${threads.length + 1}`;
        threads.push(name);
        return {
          id,
          name,
          send: async (content: unknown) => {
            posts.push({ channelId: id, content });
          },
        };
      },
    },
  };
  const client = {
    channels: { fetch: async (id: string) => (id === JOB_CHANNEL ? jobChannel : null) },
  } as unknown as Client;
  return { client, posts, threads };
}

describe('スケジュールのエージェント型ジョブがDiscordとNiuseへ送るもの', () => {
  let tmpDir: string;
  let scheduler: Scheduler;
  let discord: ReturnType<typeof createFakeDiscord>;
  let niuse: Awaited<ReturnType<typeof startFakeNiuse>>;
  let agentRuns: number;
  let agentResult: () => Promise<{ result: string; sessionId: string }>;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'schedule-agent-runner-test-'));
    niuse = await startFakeNiuse();
    vi.stubEnv('NIKECHAN_CORE_ENABLED', 'false');
    vi.stubEnv('DATA_DIR', tmpDir);
    vi.stubEnv('NIUSE_NOTIFY_URL', niuse.url);
    vi.stubEnv('NIUSE_NOTIFY_TOKEN', 'test-notify-token-0123456789abcdef');
    initSessions(tmpDir);

    discord = createFakeDiscord();

    agentRuns = 0;
    agentResult = async () => ({ result: REPLY, sessionId: 'session-1' });
    const agentRunner = {
      run: async () => {
        agentRuns++;
        return agentResult();
      },
      runStream: async () => {
        throw new Error('not used');
      },
      destroy: () => true,
    } as AgentRunner;
    const config = {
      timezone: 'Europe/Warsaw',
      agent: { backend: 'codex', config: { workdir: tmpDir, skipPermissions: false } },
      scheduler: { enabled: true, startupEnabled: true },
    } as unknown as Config;

    scheduler = new Scheduler(tmpDir, { quiet: true });
    scheduler.registerAgentRunner(
      'discord',
      createDiscordScheduleAgentRunner({
        client: discord.client,
        config,
        agentRunner,
        scheduler,
        channelPolicies: {},
      })
    );
  });

  afterEach(async () => {
    scheduler.stopAll();
    vi.unstubAllEnvs();
    await niuse.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  /** ジョブを1回動かし、スケジューラーのジョブログに残った1件を返す */
  async function runJobOnce(fields: Partial<Schedule>): Promise<{ id: string; status: string }> {
    scheduler.add({
      type: 'startup',
      message: '/conversation-summary（スケジュール実行）',
      channelId: JOB_CHANNEL,
      platform: 'discord',
      isolated: true,
      label: '会話要約',
      ...fields,
    });
    scheduler.startAll();
    const logPath = join(tmpDir, 'logs', 'scheduler.jsonl');
    await vi.waitFor(() => {
      expect(existsSync(logPath)).toBe(true);
    });
    const entries = readFileSync(logPath, 'utf-8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(entries).toHaveLength(1);
    return entries[0];
  }

  it.each([undefined, true])(
    'notifyOnSuccess=%s なら、成功時の返事をジョブのチャンネルへ送る',
    async (notifyOnSuccess) => {
      const log = await runJobOnce({ notifyOnSuccess });

      expect(log.status).toBe('completed');
      expect(discord.posts).toEqual([{ channelId: JOB_CHANNEL, content: REPLY }]);
    }
  );

  it('既定では、thread: true のジョブはスレッドを作って返事をそこへ送る', async () => {
    await runJobOnce({ thread: true });

    expect(discord.threads).toHaveLength(1);
    expect(discord.posts).toEqual([{ channelId: 'thread-1', content: REPLY }]);
  });

  it.each([false, true])(
    'notifyOnSuccess: false なら、エージェントは動くが成功時にどこへも送らない（thread=%s）',
    async (thread) => {
      const log = await runJobOnce({ notifyOnSuccess: false, thread });

      expect(agentRuns).toBe(1);
      expect(log.status).toBe('completed');
      expect(discord.threads).toEqual([]);
      expect(discord.posts).toEqual([]);
      expect(niuse.requests).toEqual([]);
    }
  );

  it('notifyOnSuccess: false でも、失敗は Niuse へ知らせ、Discord へは何も送らない', async () => {
    agentResult = async () => {
      throw new Error('boom');
    };

    const log = await runJobOnce({ notifyOnSuccess: false, thread: true });

    expect(log.status).toBe('error');
    expect(discord.threads).toEqual([]);
    expect(discord.posts).toEqual([]);
    await vi.waitFor(() => expect(niuse.requests).toHaveLength(1));
    const notice = niuse.requests[0].body;
    expect(notice).toMatchObject({ topic: 'xangi', severity: 'warn', key: `schedule:${log.id}` });
    expect(notice.title).toBe('定期ジョブ「会話要約」が失敗しました');
    expect(String(notice.body).split('\n')[0]).toBe('boom');
    expect(notice.body).toContain(log.id);
  });

  it('既定では、失敗をジョブのチャンネルと Niuse の両方へ知らせる', async () => {
    agentResult = async () => {
      throw new Error('boom');
    };

    const log = await runJobOnce({});

    expect(log.status).toBe('error');
    expect(discord.posts.map((p) => p.channelId)).toEqual([JOB_CHANNEL]);
    expect(discord.posts[0].content).toContain('boom');
    await vi.waitFor(() => expect(niuse.requests).toHaveLength(1));
    expect(niuse.requests[0].body.body).toContain('boom');
  });
});
