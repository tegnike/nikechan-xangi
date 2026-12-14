import { spawn, ChildProcess } from 'child_process';
import { cleanEnv } from './env-utils.js';
import { EventEmitter } from 'events';
import type { RunOptions, RunResult, StreamCallbacks, AgentRunner } from './agent-runner.js';
import { mergeTexts } from './agent-runner.js';
import { DEFAULT_TIMEOUT_MS } from './constants.js';
import { buildPersistentSystemPrompt, withXangiRuntimeIdentity } from './base-runner.js';
import { notifyError } from './error-notify.js';

/**
 * リクエストキューのアイテム
 */
interface QueueItem {
  prompt: string;
  options?: RunOptions;
  callbacks?: StreamCallbacks;
  resolve: (result: RunResult) => void;
  reject: (error: Error) => void;
}

/**
 * Claude Code CLI を常駐プロセスとして実行するランナー
 *
 * --input-format=stream-json を使用して、1つのプロセスで複数のリクエストを処理
 */
export class PersistentRunner extends EventEmitter implements AgentRunner {
  private process: ChildProcess | null = null;
  private processAlive = false;
  private queue: QueueItem[] = [];
  private currentItem: QueueItem | null = null;
  private buffer = '';
  private sessionId = '';
  private fullText = '';
  private shuttingDown = false;
  private cancelling = false;
  private waitingForInitialResult = false;

  // トークン使用量追跡（自動コンパクト判定用）
  private lastInputTokens = 0;

  // サーキットブレーカー: 連続クラッシュ対策
  private crashCount = 0;
  private lastCrashTime = 0;
  private static readonly MAX_CRASHES = 3;
  private static readonly CRASH_WINDOW_MS = 60000; // 1分以内に3回クラッシュで停止

  private model?: string;
  private timeoutMs: number;
  private currentTimeout: ReturnType<typeof setTimeout> | null = null;
  private workdir?: string;
  private skipPermissions: boolean;
  private systemPrompt: string;
  private sessionInitPrompt?: string;
  private resumeSessionId?: string; // プロセス再起動時に --resume で復元するセッションID
  private failedSessionIds = new Set<string>(); // 復元に失敗したセッションIDを記憶
  private pendingSessionRecovery = false; // is_errorからclose経由でリカバリするフラグ
  private processEnvOverrides: NodeJS.ProcessEnv = {};

  constructor(options?: {
    model?: string;
    timeoutMs?: number;
    workdir?: string;
    skipPermissions?: boolean;
    sessionInitPrompt?: string;
  }) {
    super();
    this.model = options?.model;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.workdir = options?.workdir;
    this.skipPermissions = options?.skipPermissions ?? false;
    this.sessionInitPrompt = options?.sessionInitPrompt;
    this.systemPrompt = buildPersistentSystemPrompt(this.workdir);
  }

  /**
   * 常駐プロセスを起動
   */
  private ensureProcess(): ChildProcess {
    if (this.process && this.processAlive) {
      return this.process;
    }

    // サーキットブレーカーチェック
    if (this.crashCount >= PersistentRunner.MAX_CRASHES) {
      const elapsed = Date.now() - this.lastCrashTime;
      if (elapsed < PersistentRunner.CRASH_WINDOW_MS) {
        throw new Error(
          `Circuit breaker open: ${this.crashCount} crashes in ${elapsed}ms. Waiting for cooldown.`
        );
      }
      // クールダウン経過後はリセット
      console.log('[persistent-runner] Circuit breaker reset after cooldown');
      this.crashCount = 0;
    }

    const args: string[] = [
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
    ];

    if (this.skipPermissions) {
      args.push('--dangerously-skip-permissions');
    }

    if (this.model) {
      args.push('--model', this.model);
    }

    // セッション復元: 保存済みセッションIDがあれば --resume で継続
    const resumeId = this.resumeSessionId || this.sessionId;
    if (resumeId && !this.failedSessionIds.has(resumeId)) {
      args.push('--resume', resumeId);
      console.log(`[persistent-runner] Resuming session: ${resumeId.slice(0, 8)}...`);
    } else if (resumeId && this.failedSessionIds.has(resumeId)) {
      console.log(
        `[persistent-runner] Skipping failed session: ${resumeId.slice(0, 8)}, starting new session`
      );
      this.resumeSessionId = undefined;
      this.sessionId = '';
    }

    args.push('--append-system-prompt', this.systemPrompt);

    console.log('[persistent-runner] Starting persistent process...');

    this.process = spawn('claude', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.workdir,
      env: cleanEnv(this.processEnvOverrides),
    });
    this.processAlive = true;

    // 新規セッション（resumeなし）かつ初期プロンプトが設定されている場合、
    // 最初のメッセージとして送信（Claude自身が指示に従って処理する）
    if (!resumeId && this.sessionInitPrompt) {
      const initMessage = {
        type: 'user',
        message: { role: 'user', content: this.sessionInitPrompt },
      };
      console.log('[persistent-runner] Sending session init prompt');
      this.process.stdin?.write(JSON.stringify(initMessage) + '\n');
      this.waitingForInitialResult = true;
    }

    this.process.stdout?.on('data', (data) => this.handleOutput(data.toString()));
    this.process.stderr?.on('data', (data) => {
      console.error('[persistent-runner] stderr:', data.toString());
    });

    this.process.on('close', (code) => {
      console.log(`[persistent-runner] Process exited with code ${code}`);
      const wasShuttingDown = this.shuttingDown;
      this.process = null;
      this.processAlive = false;
      this.buffer = ''; // バッファをクリア

      // シャットダウン中なら正常終了
      if (wasShuttingDown) {
        return;
      }
      // セッション復元リカバリ中: クラッシュ扱いせず新規セッションで再試行
      if (this.pendingSessionRecovery) {
        this.pendingSessionRecovery = false;
        console.log('[persistent-runner] Session recovery: starting new session...');
        this.processNext();
        return;
      }
      if (this.cancelling) {
        this.cancelling = false;
        // キューに次のリクエストがあれば処理
        if (this.queue.length > 0) {
          this.processNext();
        }
        return;
      }

      // セッション復元中にクラッシュした場合、セッションIDを失敗リストに追加して新規セッションで再試行
      const failedId = this.resumeSessionId || this.sessionId;
      if (failedId && !this.failedSessionIds.has(failedId)) {
        console.log(
          `[persistent-runner] Session resume crashed for ${failedId.slice(0, 8)}. Marking as failed and retrying with new session...`
        );
        this.failedSessionIds.add(failedId);
        this.resumeSessionId = undefined;
        this.sessionId = '';
        // 現在処理中のリクエストをキューの先頭に戻して再試行
        if (this.currentItem) {
          this.queue.unshift(this.currentItem);
          this.currentItem = null;
        }
        this.processNext();
        return;
      }

      // クラッシュカウンタを更新
      this.crashCount++;
      this.lastCrashTime = Date.now();
      console.warn(
        `[persistent-runner] Crash count: ${this.crashCount}/${PersistentRunner.MAX_CRASHES}`
      );

      // 現在処理中のリクエストがあればエラーで終了
      if (this.currentItem) {
        this.currentItem.reject(new Error(`Process exited unexpectedly with code ${code}`));
        this.currentItem = null;
      }

      // サーキットブレーカーがオープンでなければ再処理
      if (this.queue.length > 0 && this.crashCount < PersistentRunner.MAX_CRASHES) {
        console.log('[persistent-runner] Restarting process for queued requests...');
        this.processNext();
      } else if (this.crashCount >= PersistentRunner.MAX_CRASHES) {
        // サーキットブレーカーオープン: キューを全部エラーにする
        console.error('[persistent-runner] Circuit breaker OPEN. Rejecting all queued requests.');
        notifyError({
          key: 'xangi:circuit-breaker',
          title: 'xangi のエージェントが続けて落ち、受付を止めました',
          body: `エージェントのプロセスが${this.crashCount}回続けて落ちました（最後の終了コード ${code ?? 'null'}）。待っていた${this.queue.length}件を捨てました。\n\n最後に落ちてから1分は新しい依頼も断ります。続くなら xangi-max のログを確かめてください。`,
        });
        for (const item of this.queue) {
          item.reject(new Error('Circuit breaker open: too many process crashes'));
        }
        this.queue = [];
      }
    });

    this.process.on('error', (err) => {
      console.error('[persistent-runner] Process error:', err);
      notifyError({
        key: 'xangi:runner-process',
        title: 'xangi のエージェントのプロセスでエラーが起きました',
        body: `${err.message}\n\npersistent-runner が起動したプロセスのエラーです。`,
      });
      this.process = null;
      this.processAlive = false;

      if (this.currentItem) {
        this.currentItem.reject(err);
        this.currentItem = null;
      }
    });

    return this.process;
  }

  /**
   * stdout からの出力を処理
   */
  private handleOutput(data: string): void {
    this.buffer += data;
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() || '';

    for (const line of lines) {
      if (!line.trim()) continue;

      try {
        const json = JSON.parse(line);
        this.handleJsonMessage(json);
      } catch (e) {
        // 予期しないCLI出力をログ（デバッグ用）
        console.warn('[persistent-runner] Failed to parse JSON line:', line.slice(0, 100), e);
      }
    }
  }

  /**
   * JSON メッセージを処理
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private handleJsonMessage(json: Record<string, any>): void {
    // stream_event からトークン使用量を追跡（--verbose 出力）
    if (json.type === 'stream_event' && json.event?.type === 'message_start') {
      const inputTokens = json.event?.message?.usage?.input_tokens;
      if (typeof inputTokens === 'number') {
        this.lastInputTokens = inputTokens;
      }
    }

    if (json.type === 'system') {
      if (json.session_id) {
        this.sessionId = json.session_id;
        console.log(`[persistent-runner] Session initialized: ${this.sessionId.slice(0, 8)}...`);
      }
      if (json.subtype === 'compact_boundary') {
        const trigger = json.compact_metadata?.trigger ?? 'auto';
        const preTokens = json.compact_metadata?.pre_tokens ?? 0;
        console.log(
          `[persistent-runner] Compact detected: trigger=${trigger}, pre_tokens=${preTokens}`
        );
        this.currentItem?.callbacks?.onCompact?.(trigger, preTokens);
        // compact中はタイムアウトをリセット（圧縮に時間がかかるため）
        this.resetTimeout();
      }
    }

    if (json.type === 'assistant' && json.message?.content) {
      for (const block of json.message.content) {
        if (block.type === 'thinking') {
          this.currentItem?.callbacks?.onPhaseChange?.('thinking');
        } else if (block.type === 'tool_use') {
          this.currentItem?.callbacks?.onPhaseChange?.('tool_use', block.name);
        } else if (block.type === 'text' && block.text) {
          this.currentItem?.callbacks?.onPhaseChange?.('text');
          this.fullText += block.text;
          this.currentItem?.callbacks?.onText?.(block.text, this.fullText);
        }
      }
    }

    if (json.type === 'result') {
      if (json.session_id) {
        this.sessionId = json.session_id;
      }

      // 初期プロンプトの結果: キューには影響させずスキップ
      if (this.waitingForInitialResult) {
        console.log('[persistent-runner] Initial prompt completed, ready for requests');
        this.waitingForInitialResult = false;
        this.fullText = '';
        this.processNext();
        return;
      }

      if (json.is_error) {
        // セッション復元中のエラー: セッションIDを失敗リストに追加して新規セッションで再試行
        const failedId = this.resumeSessionId || this.sessionId;
        if (failedId && !this.failedSessionIds.has(failedId)) {
          console.log(
            `[persistent-runner] Session resume error detected for ${failedId.slice(0, 8)}. Marking as failed and retrying with new session...`
          );
          this.failedSessionIds.add(failedId);
          this.resumeSessionId = undefined;
          this.sessionId = '';
          // 現在のリクエストをキューの先頭に戻す
          if (this.currentItem) {
            this.queue.unshift(this.currentItem);
            this.currentItem = null;
          }
          // フラグを立ててプロセスをkill → closeイベントでprocessNextが呼ばれる
          this.pendingSessionRecovery = true;
          this.process?.kill();
          return;
        }

        const error = new Error(json.result || 'Unknown error');
        this.currentItem?.callbacks?.onError?.(error);
        this.currentItem?.reject(error);
      } else {
        // ストリーミング中の累積テキストと最終 result をマージ
        // （ツール呼び出し前のテキストが result から消えるのを防ぐ）
        if (json.result) {
          this.fullText = mergeTexts(this.fullText, json.result);
        }

        const result: RunResult = {
          result: this.fullText,
          sessionId: this.sessionId,
        };

        this.currentItem?.callbacks?.onComplete?.(result);
        this.currentItem?.resolve(result);
      }

      this.currentItem = null;
      this.fullText = '';

      // 次のリクエストを処理
      this.processNext();
    }
  }

  /**
   * タイムアウトタイマーを開始
   */
  private startTimeout(): void {
    this.clearCurrentTimeout();
    this.currentTimeout = setTimeout(() => {
      if (this.currentItem) {
        console.warn(
          `[persistent-runner] Request timed out after ${this.timeoutMs}ms. Killing process.`
        );
        notifyError({
          key: 'xangi:runner-timeout',
          title: 'xangi のエージェントが時間内に返事をしませんでした',
          body: `${Math.round(this.timeoutMs / 1000)}秒たっても返事が無かったので、プロセスを止めて作り直しました。\n\npersistent-runner のタイムアウトです。`,
        });
        const error = new Error(`Request timed out after ${this.timeoutMs}ms`);
        this.currentItem.callbacks?.onError?.(error);
        this.currentItem.reject(error);
        this.currentItem = null;

        // タイムアウト時はプロセスをkillして次のリクエスト用に再起動
        if (this.process) {
          this.process.kill();
          this.process = null;
          this.processAlive = false;
          this.buffer = '';
        }

        this.processNext();
      }
    }, this.timeoutMs);
  }

  /**
   * タイムアウトタイマーをクリア
   */
  private clearCurrentTimeout(): void {
    if (this.currentTimeout) {
      clearTimeout(this.currentTimeout);
      this.currentTimeout = null;
    }
  }

  /**
   * タイムアウトタイマーをリセット（compact等で時間がかかる場合に延長）
   */
  private resetTimeout(): void {
    console.log(`[persistent-runner] Timeout reset (${this.timeoutMs}ms)`);
    this.startTimeout();
  }

  /**
   * キューから次のリクエストを処理
   */
  private processNext(): void {
    if (this.currentItem || this.queue.length === 0) {
      return;
    }

    this.processEnvOverrides = this.queue[0]?.options?.extraEnv ?? {};

    // プロセスを確保（初期プロンプトの送信もここで行われる）
    let proc: ChildProcess;
    try {
      proc = this.ensureProcess();
    } catch (e) {
      const item = this.queue.shift()!;
      item.reject(e as Error);
      return;
    }

    // 初期プロンプトの完了を待つ
    if (this.waitingForInitialResult) {
      return;
    }

    this.currentItem = this.queue.shift()!;
    this.fullText = '';

    // session_idが取得済みならプロンプトに注入（episode-recorder等で使用）
    let prompt = withXangiRuntimeIdentity(this.currentItem.prompt);
    if (this.sessionId) {
      prompt = `SessionStart:session_id=${this.sessionId}\n\n${prompt}`;
    }

    // セッション継続のためのオプションを追加
    const message = {
      type: 'user',
      message: {
        role: 'user',
        content: prompt,
      },
    };

    console.log(`[persistent-runner] Sending request (queue: ${this.queue.length} remaining)`);
    proc.stdin?.write(JSON.stringify(message) + '\n');

    // タイムアウト設定: タイムアウト時はプロセスをkillして状態をクリーンに
    this.startTimeout();

    // タイムアウトをクリアするためにresolve/rejectをラップ
    const originalResolve = this.currentItem.resolve;
    const originalReject = this.currentItem.reject;

    this.currentItem.resolve = (result) => {
      this.clearCurrentTimeout();
      originalResolve(result);
    };

    this.currentItem.reject = (error) => {
      this.clearCurrentTimeout();
      originalReject(error);
    };
  }

  /**
   * リクエストを実行（キューに追加）
   */
  async run(prompt: string, options?: RunOptions): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({ prompt, options, resolve, reject });
      this.processNext();
    });
  }

  /**
   * ストリーミング実行
   */
  async runStream(
    prompt: string,
    callbacks: StreamCallbacks,
    options?: RunOptions
  ): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      this.queue.push({ prompt, options, callbacks, resolve, reject });
      this.processNext();
    });
  }

  /**
   * 現在処理中のリクエストをキャンセル
   * プロセス自体はkillして再起動（古い出力が混ざるのを防ぐ）
   */
  cancel(): boolean {
    if (!this.currentItem) {
      return false;
    }

    console.log('[persistent-runner] Cancelling current request');
    const error = new Error('Request cancelled by user');
    this.currentItem.callbacks?.onError?.(error);
    this.currentItem.reject(error);
    this.currentItem = null;
    this.fullText = '';

    // プロセスをkillして状態をクリーンにする（タイムアウト時と同じ戦略）
    // cancellingフラグでcloseイベントがクラッシュ扱いしないようにする
    if (this.process) {
      this.cancelling = true;
      this.process.kill();
      this.process = null;
      this.processAlive = false;
      this.buffer = '';
    } else {
      // プロセスがない場合はキューの次を直接処理
      this.processNext();
    }

    return true;
  }

  /**
   * プロセスを終了
   */
  shutdown(): void {
    if (this.process) {
      console.log('[persistent-runner] Shutting down persistent process...');
      this.shuttingDown = true;
      this.process.stdin?.end();
      this.process.kill();
      this.process = null;
      this.processAlive = false;
      this.buffer = '';

      // キューに残っているリクエストをキャンセル
      for (const item of this.queue) {
        item.reject(new Error('Runner is shutting down'));
      }
      this.queue = [];

      if (this.currentItem) {
        this.currentItem.reject(new Error('Runner is shutting down'));
        this.currentItem = null;
      }
    }
  }

  /**
   * 現在のセッションID
   */
  getSessionId(): string {
    return this.sessionId;
  }

  /**
   * セッションIDを設定（プロセス再起動時の --resume 用）
   */
  setSessionId(sessionId: string): void {
    this.resumeSessionId = sessionId;
    if (!this.sessionId) {
      this.sessionId = sessionId;
    }
  }

  /**
   * キューの長さ
   */
  getQueueLength(): number {
    return this.queue.length;
  }

  /**
   * 実行中または初期化待ちのリクエストがあるか
   */
  isBusy(): boolean {
    return this.currentItem !== null || this.queue.length > 0 || this.waitingForInitialResult;
  }

  /**
   * プロセスが生きているか
   */
  isAlive(): boolean {
    return this.processAlive;
  }

  /**
   * 最後に記録された入力トークン数（コンテキストサイズの近似値）
   */
  getLastInputTokens(): number {
    return this.lastInputTokens;
  }

  /**
   * サーキットブレーカーの状態を取得
   */
  getCircuitBreakerStatus(): { open: boolean; crashCount: number; lastCrashTime: number } {
    const open =
      this.crashCount >= PersistentRunner.MAX_CRASHES &&
      Date.now() - this.lastCrashTime < PersistentRunner.CRASH_WINDOW_MS;
    return { open, crashCount: this.crashCount, lastCrashTime: this.lastCrashTime };
  }

  /**
   * サーキットブレーカーをリセット
   */
  resetCircuitBreaker(): void {
    this.crashCount = 0;
    this.lastCrashTime = 0;
    console.log('[persistent-runner] Circuit breaker manually reset');
  }
}
