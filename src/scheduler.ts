import { readFileSync, mkdirSync, existsSync, watchFile, unwatchFile } from 'fs';
import { readFile, writeFile, rename, access, unlink, mkdir, appendFile } from 'fs/promises';
import { dirname, join } from 'path';
import { spawn } from 'child_process';
import { Cron } from 'croner';
import { notifyError, formatDuration } from './error-notify.js';

/** JSONC（コメント付きJSON）のコメントを除去してパースする */
function parseJsonc<T>(text: string): T {
  // 文字列リテラル内は無視しつつ // と /* */ コメントを除去
  let result = '';
  let i = 0;
  while (i < text.length) {
    // 文字列リテラル
    if (text[i] === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      result += text.slice(i, j);
      i = j;
      continue;
    }
    // 行コメント
    if (text[i] === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    // ブロックコメント
    if (text[i] === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    result += text[i++];
  }
  return JSON.parse(result) as T;
}

interface CommandResult {
  stdout: string;
  stderr: string;
}

function runShellCommand(
  command: string,
  options: { cwd: string; timeoutMs: number }
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, {
      cwd: options.cwd,
      shell: true,
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGTERM');
      setTimeout(() => {
        if (!proc.killed) proc.kill('SIGKILL');
      }, 5000).unref();
    }, options.timeoutMs);

    proc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`Command timed out after ${options.timeoutMs}ms: ${command}`));
        return;
      }
      if (code && code !== 0) {
        reject(
          new Error(
            `Command exited with code ${code}: ${command}\n${truncateCommandOutput(stderr || stdout)}`
          )
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function formatCommandJobOutput(stdout: string, stderr: string): string {
  const text = [stdout.trim(), stderr.trim() ? `stderr:\n${stderr.trim()}` : '']
    .filter(Boolean)
    .join('\n\n');
  if (!text) return '';
  return truncateCommandOutput(text);
}

function truncateCommandOutput(text: string, limit = 1800): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 20)}\n... truncated`;
}

/** スケジュール一覧の項目間区切り（splitMessage用） */
export const SCHEDULE_SEPARATOR = '{{SPLIT}}';

// ─── Types ───────────────────────────────────────────────────────────
export type ScheduleType = 'cron' | 'once' | 'startup' | 'heartbeat';
export type Platform = 'discord' | 'slack';
export interface Schedule {
  id: string;
  type: ScheduleType;
  /** cron式（type='cron'の場合）*/
  expression?: string;
  /** 実行時刻 ISO8601（type='once'の場合）*/
  runAt?: string;
  /** 送信メッセージ or エージェントへのプロンプト */
  message: string;
  /** ローカルで直接実行するコマンド（指定時はagentを経由しない） */
  command?: string;
  /** commandの実行ディレクトリ */
  commandCwd?: string;
  /** commandのタイムアウト（ミリ秒） */
  commandTimeoutMs?: number;
  /** 成功時の結果をチャンネルへ送るか（既定true）。falseのジョブの失敗は notifyError（Niuse）だけで知らせる */
  notifyOnSuccess?: boolean;
  /** 送信先チャンネルID */
  channelId: string;
  /** プラットフォーム */
  platform: Platform;
  /** 作成日時 ISO8601 */
  createdAt: string;
  /** 有効/無効 */
  enabled: boolean;
  /** ラベル（任意） */
  label?: string;
  /** heartbeatインターバル（ミリ秒、type='heartbeat'の場合） */
  intervalMs?: number;
  /** 独立セッションで実行するか（cron用） */
  isolated?: boolean;
  /** 新規スレッドで実行するか（Discord用） */
  thread?: boolean;
  /** アクティブ時間帯（heartbeat用、この範囲外はスキップ） */
  activeHours?: {
    start: string; // "HH:MM" (inclusive)
    end: string; // "HH:MM" (exclusive)
  };
}
export interface SendMessageFn {
  (channelId: string, message: string): Promise<void>;
}
export interface AgentRunFn {
  (
    prompt: string,
    channelId: string,
    options?: {
      isolated?: boolean;
      thread?: boolean;
      scheduleId?: string;
      scheduleLabel?: string;
      /** trueなら返事・スレッド・エラー表示をチャンネルへ出さない */
      silent?: boolean;
    }
  ): Promise<string>;
}
// ─── Scheduler ───────────────────────────────────────────────────────
export class Scheduler {
  private schedules: Schedule[] = [];
  private cronJobs = new Map<string, Cron>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private heartbeatTimers = new Map<string, ReturnType<typeof setInterval>>();
  private heartbeatRunning = new Map<string, boolean>();
  private executingJobs = new Set<string>();
  private filePath: string;
  private senders = new Map<Platform, SendMessageFn>();
  private agentRunners = new Map<Platform, AgentRunFn>();
  private watching = false;
  private lastSaveTime = 0;
  private lastReloadTime = 0;
  private quiet: boolean;
  private disabled = false;
  private timezone: string;
  private heartbeatMdCache: string | null = null;
  private heartbeatMdWatching = false;
  private pendingSave: Promise<void> = Promise.resolve();
  constructor(
    dataDir?: string,
    options?: {
      quiet?: boolean;
      timezone?: string;
    }
  ) {
    this.quiet = options?.quiet ?? false;
    this.timezone = options?.timezone ?? 'Asia/Tokyo';
    const dir = dataDir || join(process.cwd(), '.xangi');
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    this.filePath = join(dir, 'schedules.jsonc');
    this.load();
    this.initHeartbeatMdCache();
  }
  private initHeartbeatMdCache(): void {
    const heartbeatMdPath = join(dirname(this.filePath), 'heartbeat.md');
    // 初回読み込み（コンストラクタなので同期OK）
    if (existsSync(heartbeatMdPath)) {
      this.heartbeatMdCache = readFileSync(heartbeatMdPath, 'utf-8').trim();
    }
    // ファイル変更を監視してキャッシュを更新
    if (!this.heartbeatMdWatching) {
      this.heartbeatMdWatching = true;
      watchFile(heartbeatMdPath, { interval: 5000 }, async () => {
        try {
          const content = await readFile(heartbeatMdPath, 'utf-8');
          this.heartbeatMdCache = content.trim();
        } catch {
          this.heartbeatMdCache = null;
        }
      });
    }
  }
  private log(message: string): void {
    if (!this.quiet) {
      console.log(message);
    }
  }
  // ─── Sender Registration ──────────────────────────────────────────
  /**
   * プラットフォームのメッセージ送信関数を登録
   */
  registerSender(platform: Platform, sender: SendMessageFn): void {
    this.senders.set(platform, sender);
  }
  /**
   * プラットフォームのエージェント実行関数を登録
   */
  registerAgentRunner(platform: Platform, runner: AgentRunFn): void {
    this.agentRunners.set(platform, runner);
  }
  // ─── CRUD ─────────────────────────────────────────────────────────
  /**
   * スケジュールを追加
   */
  add(schedule: Omit<Schedule, 'id' | 'createdAt' | 'enabled'>): Schedule {
    // Validate
    if (schedule.type === 'cron') {
      if (!schedule.expression) {
        throw new Error(
          `Invalid cron expression: ${schedule.expression}\n` +
            '例: "0 9 * * *"（毎日9時）, "*/30 * * * *"（30分毎）'
        );
      }
      try {
        new Cron(schedule.expression);
      } catch {
        throw new Error(
          `Invalid cron expression: ${schedule.expression}\n` +
            '例: "0 9 * * *"（毎日9時）, "*/30 * * * *"（30分毎）'
        );
      }
    } else if (schedule.type === 'once') {
      if (!schedule.runAt) {
        throw new Error('runAt is required for one-time schedule');
      }
      const runTime = new Date(schedule.runAt).getTime();
      if (isNaN(runTime)) {
        throw new Error(`Invalid date: ${schedule.runAt}`);
      }
      if (runTime <= Date.now()) {
        throw new Error('runAt must be in the future');
      }
    } else if (schedule.type === 'heartbeat') {
      if (!schedule.intervalMs || schedule.intervalMs < 60000) {
        throw new Error('heartbeat requires intervalMs >= 60000 (1 minute minimum)');
      }
    } else if (schedule.type === 'startup') {
      // startup type needs no additional validation
    } else {
      throw new Error(`Unknown schedule type: ${schedule.type}`);
    }
    const newSchedule: Schedule = {
      ...schedule,
      id: this.generateId(),
      createdAt: new Date().toISOString(),
      enabled: true,
    };
    this.schedules.push(newSchedule);
    this.save();
    if (!this.disabled) {
      this.startJob(newSchedule);
    }
    return newSchedule;
  }
  /**
   * スケジュールを削除
   */
  remove(id: string): boolean {
    const index = this.schedules.findIndex((s) => s.id === id);
    if (index === -1) return false;
    this.stopJob(id);
    this.schedules.splice(index, 1);
    this.save();
    return true;
  }
  /**
   * スケジュール一覧を取得
   */
  list(channelId?: string, platform?: Platform): Schedule[] {
    let result = this.schedules;
    if (channelId) {
      result = result.filter((s) => s.channelId === channelId);
    }
    if (platform) {
      result = result.filter((s) => s.platform === platform);
    }
    return result;
  }
  /**
   * スケジュールを取得
   */
  get(id: string): Schedule | undefined {
    return this.schedules.find((s) => s.id === id);
  }
  /**
   * スケジュールを有効/無効に切り替え
   */
  toggle(id: string): Schedule | undefined {
    const schedule = this.schedules.find((s) => s.id === id);
    if (!schedule) return undefined;
    schedule.enabled = !schedule.enabled;
    this.save();
    if (!this.disabled) {
      if (schedule.enabled) {
        this.startJob(schedule);
      } else {
        this.stopJob(id);
      }
    }
    return schedule;
  }
  // ─── Job Management ───────────────────────────────────────────────
  /**
   * 全スケジュールのジョブを開始（起動時に呼ぶ）
   */
  startAll(options?: { enabled?: boolean; startupEnabled?: boolean }): void {
    const schedulerEnabled = options?.enabled ?? true;
    const startupEnabled = options?.startupEnabled ?? true;

    if (!schedulerEnabled) {
      this.disabled = true;
      this.log('[scheduler] Scheduler is disabled (SCHEDULER_ENABLED=false), skipping all jobs');
      this.startWatching();
      return;
    }

    const startupTasks: Schedule[] = [];
    for (const schedule of this.schedules) {
      if (schedule.enabled) {
        if (schedule.type === 'startup') {
          startupTasks.push(schedule);
        } else {
          this.startJob(schedule);
        }
      }
    }
    this.startWatching();
    const regularJobs = this.schedules.filter((s) => s.enabled && s.type !== 'startup').length;
    this.log(`[scheduler] Started ${regularJobs} jobs, ${startupTasks.length} startup tasks`);

    if (!startupEnabled) {
      this.log('[scheduler] Startup tasks disabled (STARTUP_ENABLED=false), skipping');
      return;
    }

    // Execute startup tasks
    for (const task of startupTasks) {
      this.log(`[scheduler] Executing startup task: ${task.id}`);
      this.executeJob(task).catch((err) => {
        console.error(`[scheduler] Startup task failed: ${task.id}`, err);
      });
    }
  }
  /**
   * 全ジョブを停止（シャットダウン時に呼ぶ）
   */
  stopAll(): void {
    this.stopWatching();
    for (const [id] of this.cronJobs) {
      this.stopJob(id);
    }
    for (const [id] of this.timers) {
      this.stopJob(id);
    }
    for (const [id] of this.heartbeatTimers) {
      this.stopJob(id);
    }
  }
  // ─── File Watching ────────────────────────────────────────────────
  /**
   * ファイル変更を監視して自動リロード（CLI等からの外部変更を検知）
   */
  private startWatching(): void {
    if (this.watching) return;
    this.watching = true;
    watchFile(this.filePath, { interval: 2000 }, () => {
      const now = Date.now();
      // 自分自身の保存による変更は無視（2秒以内）
      if (now - this.lastSaveTime < 2000) return;
      // 連続イベント発火を防ぐ（debounce: 1秒以内の重複は無視）
      if (now - this.lastReloadTime < 1000) return;
      this.lastReloadTime = now;
      this.log('[scheduler] File change detected, reloading...');
      this.reload();
    });
  }
  private stopWatching(): void {
    if (this.watching) {
      unwatchFile(this.filePath);
      this.watching = false;
    }
    if (this.heartbeatMdWatching) {
      const heartbeatMdPath = join(dirname(this.filePath), 'heartbeat.md');
      unwatchFile(heartbeatMdPath);
      this.heartbeatMdWatching = false;
    }
  }
  /**
   * ファイルから再読み込みしてジョブを再起動
   */
  private reload(): void {
    // 既存ジョブを全停止
    for (const [id] of this.cronJobs) {
      this.stopJob(id);
    }
    for (const [id] of this.timers) {
      this.stopJob(id);
    }
    for (const [id] of this.heartbeatTimers) {
      this.stopJob(id);
    }
    // 非同期で再読み込み
    this.loadAsync().then(() => {
      // 有効なジョブを再開（スケジューラ無効時はスキップ）
      if (!this.disabled) {
        for (const schedule of this.schedules) {
          if (schedule.enabled) {
            this.startJob(schedule);
          }
        }
      }
      this.log(
        `[scheduler] Reloaded: ${this.schedules.filter((s) => s.enabled).length} active jobs`
      );
    });
  }
  private startJob(schedule: Schedule): void {
    // 既に動いていたら止める
    this.stopJob(schedule.id);
    if (schedule.type === 'cron' && schedule.expression) {
      const job = new Cron(schedule.expression, { timezone: this.timezone }, () => {
        this.executeJob(schedule);
      });
      this.cronJobs.set(schedule.id, job);
      this.log(
        `[scheduler] Cron job started: ${schedule.id} (${schedule.expression}) → ${schedule.channelId}`
      );
    } else if (schedule.type === 'once' && schedule.runAt) {
      const delay = new Date(schedule.runAt).getTime() - Date.now();
      if (delay <= 0) {
        // 既に過ぎている → 即実行して削除
        this.log(`[scheduler] One-time job ${schedule.id} is past due, executing now`);
        this.executeJob(schedule);
        this.remove(schedule.id);
        return;
      }
      const timer = setTimeout(() => {
        this.executeJob(schedule);
        // 単発は実行後に削除
        this.remove(schedule.id);
      }, delay);
      this.timers.set(schedule.id, timer);
      const runDate = new Date(schedule.runAt);
      this.log(
        `[scheduler] Timer set: ${schedule.id} → ${runDate.toLocaleString('ja-JP', { timeZone: this.timezone })} (${Math.round(delay / 1000)}s)`
      );
    } else if (schedule.type === 'heartbeat' && schedule.intervalMs) {
      const timer = setInterval(() => {
        this.executeHeartbeat(schedule);
      }, schedule.intervalMs);
      this.heartbeatTimers.set(schedule.id, timer);
      const minutes = Math.round(schedule.intervalMs / 60000);
      this.log(
        `[scheduler] Heartbeat started: ${schedule.id} (every ${minutes}min) → ${schedule.channelId}`
      );
    }
  }
  private stopJob(id: string): void {
    const cronJob = this.cronJobs.get(id);
    if (cronJob) {
      cronJob.stop();
      this.cronJobs.delete(id);
    }
    const timer = this.timers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(id);
    }
    const hbTimer = this.heartbeatTimers.get(id);
    if (hbTimer) {
      clearInterval(hbTimer);
      this.heartbeatTimers.delete(id);
      this.heartbeatRunning.delete(id);
    }
  }
  private isWithinActiveHours(activeHours: { start: string; end: string }): boolean {
    const now = new Date();
    const timeStr = now.toLocaleTimeString('en-GB', {
      timeZone: this.timezone,
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
    });
    const [nowH, nowM] = timeStr.split(':').map(Number);
    const nowMinutes = nowH * 60 + nowM;
    const [startH, startM] = activeHours.start.split(':').map(Number);
    const [endH, endM] = activeHours.end.split(':').map(Number);
    const startMinutes = startH * 60 + startM;
    const endMinutes = endH * 60 + endM;
    if (startMinutes <= endMinutes) {
      return nowMinutes >= startMinutes && nowMinutes < endMinutes;
    }
    // 日跨ぎ（例: 22:00〜06:00）
    return nowMinutes >= startMinutes || nowMinutes < endMinutes;
  }
  private async executeHeartbeat(schedule: Schedule): Promise<void> {
    if (schedule.activeHours && !this.isWithinActiveHours(schedule.activeHours)) {
      this.log(`[scheduler] Heartbeat ${schedule.id} outside active hours, skipping`);
      return;
    }
    if (this.heartbeatRunning.get(schedule.id)) {
      this.log(`[scheduler] Heartbeat ${schedule.id} still running, skipping this tick`);
      return;
    }
    this.heartbeatRunning.set(schedule.id, true);
    try {
      // heartbeat.mdはキャッシュから読み込み（ファイル監視で自動更新）
      const checklist = this.heartbeatMdCache ?? '';
      const prompt = checklist
        ? `## Heartbeat Checklist\n${checklist}\n\n## 追加指示\n${schedule.message}\n\n何もアクションが不要なら [SILENT] とだけ返してください。`
        : `${schedule.message}\n\n何もアクションが不要なら [SILENT] とだけ返してください。`;

      const enhancedSchedule = { ...schedule, message: prompt };
      await this.executeJob(enhancedSchedule);
    } finally {
      this.heartbeatRunning.delete(schedule.id);
    }
  }
  private async executeJob(schedule: Schedule): Promise<void> {
    // 同一ジョブの同時実行を防ぐ（cron/heartbeat/startup共通）
    if (this.executingJobs.has(schedule.id)) {
      this.log(`[scheduler] Job ${schedule.id} already running, skipping duplicate trigger`);
      return;
    }
    this.executingJobs.add(schedule.id);
    try {
      if (schedule.command) {
        await this.executeCommandJob(schedule);
        return;
      }

      // 常にagentモードで実行
      const agentRunner = this.agentRunners.get(schedule.platform);
      if (!agentRunner) {
        // agentRunnerがない場合はフォールバック
        const sender = this.senders.get(schedule.platform);
        if (sender) {
          const prefix = schedule.label ? `⏰ **${schedule.label}**\n` : '⏰ ';
          await sender(schedule.channelId, `${prefix}${schedule.message}`);
          this.log(`[scheduler] Executed (fallback): ${schedule.id} → ${schedule.channelId}`);
        } else {
          console.error(`[scheduler] No runner/sender for platform: ${schedule.platform}`);
        }
        return;
      }
      const startTime = Date.now();
      const runAgent = () =>
        agentRunner(schedule.message, schedule.channelId, {
          isolated: schedule.isolated,
          thread: schedule.thread,
          scheduleId: schedule.id,
          scheduleLabel: schedule.label,
          silent: schedule.notifyOnSuccess === false,
        });
      try {
        this.log(`[scheduler] Running agent for: ${schedule.id}`);
        let result: string;
        try {
          result = await runAgent();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('shutting down')) {
            this.log(`[scheduler] Runner was shutting down for ${schedule.id}, retrying...`);
            await new Promise((r) => setTimeout(r, 2000));
            result = await runAgent();
          } else {
            throw err;
          }
        }
        this.log(`[scheduler] Agent completed: ${schedule.id} (${result.length} chars)`);
        this.writeJobLog(schedule.id, 'completed', Date.now() - startTime, result.length);
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.error(`[scheduler] Failed to execute ${schedule.id}:`, error);
        this.writeJobLog(schedule.id, 'error', Date.now() - startTime, 0, errMsg);
        this.notifyJobFailure(schedule, errMsg, Date.now() - startTime);
      }
    } finally {
      this.executingJobs.delete(schedule.id);
    }
  }

  private async executeCommandJob(schedule: Schedule): Promise<void> {
    const startTime = Date.now();
    try {
      this.log(`[scheduler] Running command for: ${schedule.id}`);
      const result = await runShellCommand(schedule.command || '', {
        cwd: schedule.commandCwd || process.env.WORKSPACE_PATH || process.cwd(),
        timeoutMs: schedule.commandTimeoutMs || 20 * 60 * 1000,
      });
      this.log(`[scheduler] Command completed: ${schedule.id} (${result.stdout.length} chars)`);
      this.writeJobLog(schedule.id, 'completed', Date.now() - startTime, result.stdout.length);

      const sender = this.senders.get(schedule.platform);
      if (sender && schedule.notifyOnSuccess !== false) {
        const label = schedule.label || schedule.id;
        const output = formatCommandJobOutput(result.stdout, result.stderr);
        await sender(schedule.channelId, `✅ ${label}\n${output || '完了しました。'}`);
      }
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error(`[scheduler] Failed to execute command ${schedule.id}:`, error);
      this.writeJobLog(schedule.id, 'error', Date.now() - startTime, 0, errMsg);
      this.notifyJobFailure(schedule, errMsg, Date.now() - startTime);
    }
  }

  /** 失敗を Niuse へ知らせる。key はジョブごとなので、マスターが開くまで1枚にまとまる */
  private notifyJobFailure(schedule: Schedule, errMsg: string, durationMs: number): void {
    const reason = errMsg.trim() || '(理由を取れませんでした)';
    void notifyError({
      key: `schedule:${schedule.id}`,
      title: `定期ジョブ「${schedule.label || schedule.id}」が失敗しました`,
      body: [
        reason.length > 3000 ? `${reason.slice(0, 2999)}…` : reason,
        '',
        `ジョブ ${schedule.id} は ${formatDuration(durationMs)} 動いて失敗しました。記録は xangi の .xangi/logs/scheduler.jsonl にあります。`,
      ].join('\n'),
    });
  }

  private writeJobLog(
    scheduleId: string,
    status: string,
    durationMs: number,
    resultChars: number,
    error?: string
  ): void {
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      id: scheduleId,
      status,
      duration_ms: durationMs,
      result_chars: resultChars,
    };
    if (error) entry.error = error;
    const logPath = join(dirname(this.filePath), 'logs', 'scheduler.jsonl');
    const logDir = dirname(logPath);
    mkdir(logDir, { recursive: true })
      .then(() => appendFile(logPath, JSON.stringify(entry) + '\n'))
      .catch((err) => console.error('[scheduler] Failed to write job log:', err));
  }
  // ─── Persistence ──────────────────────────────────────────────────
  /** 同期読み込み（コンストラクタ用） */
  private load(): void {
    try {
      if (existsSync(this.filePath)) {
        const raw = readFileSync(this.filePath, 'utf-8');
        this.schedules = parseJsonc(raw);
        this.log(`[scheduler] Loaded ${this.schedules.length} schedules from ${this.filePath}`);
      }
    } catch (error) {
      console.error('[scheduler] Failed to load schedules:', error);
      this.schedules = [];
    }
  }
  /** 非同期読み込み（reload用） */
  private async loadAsync(): Promise<void> {
    try {
      await access(this.filePath);
      const raw = await readFile(this.filePath, 'utf-8');
      this.schedules = parseJsonc(raw);
      this.log(`[scheduler] Loaded ${this.schedules.length} schedules from ${this.filePath}`);
    } catch (error) {
      console.error('[scheduler] Failed to load schedules:', error);
      this.schedules = [];
    }
  }
  private save(): void {
    // 非同期で保存（イベントループをブロックしない）
    this.pendingSave = this.saveAsync().catch((error) => {
      console.error('[scheduler] Failed to save schedules:', error);
    });
  }
  /** 保存完了を待つ（テスト用） */
  async waitForSave(): Promise<void> {
    await this.pendingSave;
  }
  private async saveAsync(): Promise<void> {
    const dir = dirname(this.filePath);
    try {
      await access(dir);
    } catch {
      await mkdir(dir, { recursive: true });
    }
    this.lastSaveTime = Date.now();
    // アトミック書き込み: 一時ファイル → リネーム
    const tmpPath = `${this.filePath}.tmp`;
    try {
      await writeFile(tmpPath, JSON.stringify(this.schedules, null, 2), 'utf-8');
      await rename(tmpPath, this.filePath);
    } catch (error) {
      // 一時ファイルが残っていたら削除
      try {
        await unlink(tmpPath);
      } catch {
        // クリーンアップ失敗は無視
      }
      throw error;
    }
  }
  private generateId(): string {
    return `sch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  }
}
// ─── Formatter ───────────────────────────────────────────────────────
/**
 * スケジュール一覧をフォーマット
 */
export function formatScheduleList(
  schedules: Schedule[],
  options?: { enabled?: boolean; startupEnabled?: boolean }
): string {
  const schedulerEnabled = options?.enabled ?? true;
  const startupEnabled = options?.startupEnabled ?? true;

  const statusHeader: string[] = [];
  if (!schedulerEnabled) {
    statusHeader.push('⚠️ **スケジューラは無効です** (`SCHEDULER_ENABLED=false`)');
  }
  if (!startupEnabled) {
    statusHeader.push('⚠️ **スタートアップは無効です** (`STARTUP_ENABLED=false`)');
  }

  if (schedules.length === 0) {
    const header = statusHeader.length > 0 ? statusHeader.join('\n') + '\n\n' : '';
    return header + '📋 スケジュールはありません';
  }

  // Split into regular schedules and startup tasks
  const regularSchedules = schedules.filter((s) => s.type !== 'startup');
  const startupTasks = schedules.filter((s) => s.type === 'startup');

  const formatItem = (s: Schedule, i: number): string => {
    const status = s.enabled ? '✅' : '⏸️';
    const label = s.label ? ` [${s.label}]` : '';
    const channelMention = `<#${s.channelId}>`;

    if (s.type === 'heartbeat' && s.intervalMs) {
      const minutes = Math.round(s.intervalMs / 60000);
      const humanInterval = minutes >= 60 ? `${Math.round(minutes / 60)}時間` : `${minutes}分`;
      const activeHoursInfo = s.activeHours ? ` (${s.activeHours.start}–${s.activeHours.end})` : '';
      return (
        `**${i + 1}.** ${status} 💓 ${humanInterval}毎に巡回${activeHoursInfo}${label}\n` +
        `└ 📝 ${s.message}\n` +
        `└ 📢 ${channelMention}\n` +
        `└ 🆔 \`${s.id}\``
      );
    } else if (s.type === 'cron' && s.expression) {
      const humanReadable = cronToHuman(s.expression);
      const isolatedMark = s.isolated ? ' 🔒独立' : '';
      const threadMark = s.thread ? ' 🧵スレッド' : '';
      return (
        `**${i + 1}.** ${status} 📅 ${humanReadable}${isolatedMark}${threadMark}${label}\n` +
        `└ 📝 ${s.message}\n` +
        `└ 📢 ${channelMention}\n` +
        `└ 🔄 \`${s.expression}\`\n` +
        `└ 🆔 \`${s.id}\``
      );
    } else if (s.type === 'startup') {
      return (
        `**${i + 1}.** ${status} 🚀 起動時に実行${label}\n` +
        `└ 📝 ${s.message}\n` +
        `└ 📢 ${channelMention}\n` +
        `└ 🆔 \`${s.id}\``
      );
    } else {
      // once (単発)
      return (
        `**${i + 1}.** ${status} ⏰ ${formatTime(s.runAt!)}${label}\n` +
        `└ 📝 ${s.message}\n` +
        `└ 📢 ${channelMention}\n` +
        `└ 🆔 \`${s.id}\``
      );
    }
  };

  const sections: string[] = [];

  if (regularSchedules.length > 0) {
    const lines = regularSchedules.map((s, i) => formatItem(s, i));
    sections.push(
      `📋 **スケジュール一覧** (${regularSchedules.length}件)\n\n${lines.join('\n' + SCHEDULE_SEPARATOR + '\n')}`
    );
  }

  if (startupTasks.length > 0) {
    const lines = startupTasks.map((s, i) => formatItem(s, i));
    sections.push(
      `🚀 **スタートアップタスク** (${startupTasks.length}件)\n\n${lines.join('\n' + SCHEDULE_SEPARATOR + '\n')}`
    );
  }

  const header = statusHeader.length > 0 ? statusHeader.join('\n') + '\n\n' : '';
  return header + sections.join('\n' + SCHEDULE_SEPARATOR + '\n') + '\n';
}
function formatTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString('ja-JP');
}
/**
 * cron式を人間が読める形式に変換
 * @param expression cron式 (分 時 日 月 曜日)
 */
function cronToHuman(expression: string): string {
  const parts = expression.split(/\s+/);
  if (parts.length !== 5) return expression;
  const [min, hour, dayOfMonth, month, dayOfWeek] = parts;
  // 曜日マップ
  const dayNames: Record<string, string> = {
    '0': '日',
    '1': '月',
    '2': '火',
    '3': '水',
    '4': '木',
    '5': '金',
    '6': '土',
    '7': '日',
  };
  // 時刻をフォーマット
  const formatHourMin = (h: string, m: string): string => {
    if (h === '*' && m === '*') return '';
    if (h === '*') return `毎時 ${m}分`;
    if (m === '*') return `${h}時台`;
    return `${h.padStart(2, '0')}:${m.padStart(2, '0')}`;
  };
  // 毎N分/毎N時間
  const intervalMatch = min.match(/^\*\/(\d+)$/);
  if (intervalMatch && hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return `${intervalMatch[1]}分毎`;
  }
  const hourIntervalMatch = hour.match(/^\*\/(\d+)$/);
  if (
    hourIntervalMatch &&
    min !== '*' &&
    dayOfMonth === '*' &&
    month === '*' &&
    dayOfWeek === '*'
  ) {
    return `${hourIntervalMatch[1]}時間毎 (${min}分)`;
  }
  // 毎時
  if (hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return min === '0' ? '毎時' : `毎時 ${min}分`;
  }
  // 毎日
  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*') {
    return `毎日 ${formatHourMin(hour, min)}`;
  }
  // 特定の曜日
  if (dayOfMonth === '*' && month === '*' && dayOfWeek !== '*') {
    // 範囲形式 (1-5 = 月〜金)
    const rangeMatch = dayOfWeek.match(/^(\d)-(\d)$/);
    if (rangeMatch) {
      const start = dayNames[rangeMatch[1]] || rangeMatch[1];
      const end = dayNames[rangeMatch[2]] || rangeMatch[2];
      if (start === '月' && end === '金') {
        return `平日 ${formatHourMin(hour, min)}`;
      }
      return `${start}〜${end}曜 ${formatHourMin(hour, min)}`;
    }
    // 単一の曜日
    const dayName = dayNames[dayOfWeek] || dayOfWeek;
    return `毎週${dayName}曜 ${formatHourMin(hour, min)}`;
  }
  // 特定の日
  if (dayOfMonth !== '*' && month === '*' && dayOfWeek === '*') {
    return `毎月${dayOfMonth}日 ${formatHourMin(hour, min)}`;
  }
  // その他: そのまま返す
  return expression;
}
// ─── Parser ──────────────────────────────────────────────────────────
/**
 * 自然言語風の入力をパースしてスケジュールパラメータに変換
 *
 * 対応フォーマット:
 * - "30分後 ミーティング開始" → once, 30分後
 * - "1時間後 休憩しよう" → once, 1時間後
 * - "15:00 レビュー" → once, 今日15:00（過ぎていたら明日）
 * - "毎日 9:00 おはよう" → cron, 0 9 * * *
 * - "毎時 チェック" → cron, 0 * * * *
 * - "cron 0 9 * * * おはよう" → cron, 直接指定
 */
export function parseScheduleInput(input: string): {
  type: ScheduleType;
  expression?: string;
  runAt?: string;
  intervalMs?: number;
  isolated?: boolean;
  activeHours?: { start: string; end: string };
  message: string;
  targetChannelId?: string;
} | null {
  let trimmed = input.trim();
  // -c <#channelId> または --channel <#channelId> オプションを抽出
  let targetChannelId: string | undefined;
  const channelOptMatch = trimmed.match(/(?:^|\s)(?:-c|--channel)\s+<#(\d+)>(?:\s|$)/);
  if (channelOptMatch) {
    targetChannelId = channelOptMatch[1];
    trimmed = trimmed.replace(channelOptMatch[0], ' ').trim();
  }
  // <#channelId> が先頭にある場合も対応
  const channelPrefixMatch = trimmed.match(/^<#(\d+)>\s+/);
  if (!targetChannelId && channelPrefixMatch) {
    targetChannelId = channelPrefixMatch[1];
    trimmed = trimmed.replace(channelPrefixMatch[0], '').trim();
  }
  // --active HH:MM-HH:MM オプションを抽出（heartbeat用）
  let activeHours: { start: string; end: string } | undefined;
  const activeMatch = trimmed.match(/(?:^|\s)--active\s+(\d{1,2}:\d{2})-(\d{1,2}:\d{2})(?:\s|$)/);
  if (activeMatch) {
    activeHours = { start: activeMatch[1], end: activeMatch[2] };
    trimmed = trimmed.replace(activeMatch[0], ' ').trim();
  }
  // cron式の直接指定（--isolated対応）: "cron --isolated 0 9 * * * メッセージ"
  const cronIsolatedMatch = trimmed.match(/^cron\s+--isolated\s+((?:\S+\s+){4}\S+)\s+(.+)$/i);
  if (cronIsolatedMatch) {
    return {
      type: 'cron',
      expression: cronIsolatedMatch[1].trim(),
      message: cronIsolatedMatch[2].trim(),
      isolated: true,
      targetChannelId,
    };
  }
  // cron式の直接指定: "cron 0 9 * * * メッセージ"
  const cronMatch = trimmed.match(/^cron\s+((?:\S+\s+){4}\S+)\s+(.+)$/i);
  if (cronMatch) {
    return {
      type: 'cron',
      expression: cronMatch[1].trim(),
      message: cronMatch[2].trim(),
      targetChannelId,
    };
  }
  // "毎日 HH:MM メッセージ"
  const dailyMatch = trimmed.match(/^毎日\s+(\d{1,2}):(\d{2})\s+(.+)$/);
  if (dailyMatch) {
    const hour = parseInt(dailyMatch[1], 10);
    const min = parseInt(dailyMatch[2], 10);
    return {
      type: 'cron',
      expression: `${min} ${hour} * * *`,
      message: dailyMatch[3].trim(),
      targetChannelId,
    };
  }
  // "毎時 メッセージ" or "毎時 MM分 メッセージ"
  const hourlyMatch = trimmed.match(/^毎時\s+(?:(\d{1,2})分\s+)?(.+)$/);
  if (hourlyMatch) {
    const min = hourlyMatch[1] ? parseInt(hourlyMatch[1], 10) : 0;
    return {
      type: 'cron',
      expression: `${min} * * * *`,
      message: hourlyMatch[2].trim(),
      targetChannelId,
    };
  }
  // "毎週月曜 HH:MM メッセージ" (曜日対応)
  const weeklyMatch = trimmed.match(/^毎週(月|火|水|木|金|土|日)曜?\s+(\d{1,2}):(\d{2})\s+(.+)$/);
  if (weeklyMatch) {
    const dayMap: Record<string, number> = {
      日: 0,
      月: 1,
      火: 2,
      水: 3,
      木: 4,
      金: 5,
      土: 6,
    };
    const day = dayMap[weeklyMatch[1]] ?? 1;
    const hour = parseInt(weeklyMatch[2], 10);
    const min = parseInt(weeklyMatch[3], 10);
    return {
      type: 'cron',
      expression: `${min} ${hour} * * ${day}`,
      message: weeklyMatch[4].trim(),
      targetChannelId,
    };
  }
  // "N分後 メッセージ" or "N時間後 メッセージ"
  const relativeMatch = trimmed.match(/^(\d+)\s*(分|時間|秒)後?\s+(.+)$/);
  if (relativeMatch) {
    const amount = parseInt(relativeMatch[1], 10);
    const unit = relativeMatch[2];
    let ms: number;
    switch (unit) {
      case '秒':
        ms = amount * 1000;
        break;
      case '分':
        ms = amount * 60 * 1000;
        break;
      case '時間':
        ms = amount * 60 * 60 * 1000;
        break;
      default:
        return null;
    }
    return {
      type: 'once',
      runAt: new Date(Date.now() + ms).toISOString(),
      message: relativeMatch[3].trim(),
      targetChannelId,
    };
  }
  // "HH:MM メッセージ" → 今日のその時刻（過ぎていたら明日）
  const timeMatch = trimmed.match(/^(\d{1,2}):(\d{2})\s+(.+)$/);
  if (timeMatch) {
    const hour = parseInt(timeMatch[1], 10);
    const min = parseInt(timeMatch[2], 10);
    const now = new Date();
    // ローカルタイムゾーンで判定
    const currentMinutes = now.getHours() * 60 + now.getMinutes();
    const targetMinutes = hour * 60 + min;
    let diffMinutes = targetMinutes - currentMinutes;
    if (diffMinutes <= 0) {
      diffMinutes += 24 * 60; // 明日
    }
    const runAt = new Date(now.getTime() + diffMinutes * 60 * 1000);
    return {
      type: 'once',
      runAt: runAt.toISOString(),
      message: timeMatch[3].trim(),
      targetChannelId,
    };
  }
  // "YYYY-MM-DD HH:MM メッセージ"
  const dateTimeMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})\s+(.+)$/);
  if (dateTimeMatch) {
    const dateStr = dateTimeMatch[1];
    const hour = parseInt(dateTimeMatch[2], 10);
    const min = parseInt(dateTimeMatch[3], 10);
    // ローカルタイムゾーンとして解釈
    const runAt = new Date(
      `${dateStr}T${String(hour).padStart(2, '0')}:${String(min).padStart(2, '0')}:00`
    );
    return {
      type: 'once',
      runAt: runAt.toISOString(),
      message: dateTimeMatch[4].trim(),
      targetChannelId,
    };
  }
  // "heartbeat NNm メッセージ" or "巡回 NN分 メッセージ"
  const heartbeatMatch = trimmed.match(
    /^(?:heartbeat|ハートビート|巡回)\s+(\d+)\s*(m|min|分|h|時間)\s+(.+)$/i
  );
  if (heartbeatMatch) {
    const amount = parseInt(heartbeatMatch[1], 10);
    const unit = heartbeatMatch[2].toLowerCase();
    const intervalMs =
      unit === 'h' || unit === '時間' ? amount * 60 * 60 * 1000 : amount * 60 * 1000;
    return {
      type: 'heartbeat',
      intervalMs,
      activeHours,
      message: heartbeatMatch[3].trim(),
      targetChannelId,
    };
  }
  // "起動時 メッセージ" or "startup メッセージ"
  const startupMatch = trimmed.match(/^(?:起動時|startup)\s+(.+)$/i);
  if (startupMatch) {
    return {
      type: 'startup',
      message: startupMatch[1].trim(),
      targetChannelId,
    };
  }
  return null;
}
