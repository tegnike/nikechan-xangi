/**
 * 失敗を Niuse の通知の入口（POST /notify）へ warn のカードとして知らせる。
 *
 * 鍵は NIUSE_NOTIFY_TOKEN、送り先は NIUSE_NOTIFY_URL（既定 https://tegnike.com/muse/notify）。
 * 同じ key の知らせは、マスターがカードを開くまで Niuse が1枚にまとめ、夜はプッシュの音を消す。
 * 間引きや夜の扱いはこちらでは持たない。鍵が無いときと送れなかったときは、ログに
 * [error-notify] を残すだけで、例外は投げない。
 */

export interface ErrorNotice {
  /** 続いている1つの出来事を表す ASCII（例 schedule:sch_conv_summary） */
  key: string;
  /** 何が起きたかを一言で */
  title: string;
  /** 最初の行がプッシュの本文になる */
  body: string;
}

const DEFAULT_URL = 'https://tegnike.com/muse/notify';
const TITLE_LIMIT = 120;
const BODY_LIMIT = 4000;
const TIMEOUT_MS = 20_000;

function notifyUrl(): string {
  return process.env.NIUSE_NOTIFY_URL || DEFAULT_URL;
}

function fit(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

/**
 * 起動時に1回、知らせが送れる状態かをログに出す。
 */
export function initErrorNotify(): void {
  if (process.env.NIUSE_NOTIFY_TOKEN) {
    console.log(`[error-notify] Enabled → ${notifyUrl()}`);
  } else {
    console.log('[error-notify] NIUSE_NOTIFY_TOKEN not set, notifications disabled');
  }
}

/**
 * 失敗を1件知らせる。例外は投げない（呼び出し側は待たなくてよい）。
 */
export async function notifyError(notice: ErrorNotice): Promise<void> {
  const token = process.env.NIUSE_NOTIFY_TOKEN;
  if (!token) {
    console.error(`[error-notify] NIUSE_NOTIFY_TOKEN not set, dropped: ${notice.key}`);
    return;
  }
  const payload = {
    topic: 'xangi',
    severity: 'warn',
    key: notice.key,
    title: fit(notice.title.split(/\s+/).filter(Boolean).join(' '), TITLE_LIMIT),
    body: fit(notice.body.trim(), BODY_LIMIT),
  };
  try {
    const res = await fetch(notifyUrl(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      console.error(`[error-notify] Niuse returned HTTP ${res.status} for ${notice.key}: ${detail}`);
    }
  } catch (err) {
    console.error(
      `[error-notify] Failed to reach ${notifyUrl()} for ${notice.key}:`,
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * 実行時間を見やすい文字列にする
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${(ms / 60000).toFixed(1)}min`;
}
