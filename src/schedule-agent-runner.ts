import type { Client, Message } from 'discord.js';
import type { AgentRunner } from './agent-runner.js';
import { ClaudeCodeRunner } from './claude-code.js';
import type { Config } from './config.js';
import { DISCORD_SAFE_LENGTH } from './constants.js';
import { handleDiscordCommand, handleDiscordCommandsInResponse } from './discord-commands.js';
import { extractFilePaths, stripFilePaths } from './file-utils.js';
import { buildNikechanCorePrompt } from './lib/nikechan-core.js';
import { splitMessage } from './message-utils.js';
import { extractDiscordSendFromPrompt, stripCommandsFromDisplay } from './prompt-processor.js';
import { buildAgentExtraEnv } from './run-context.js';
import { executeScheduleFromResponse } from './schedule-handler.js';
import type { AgentRunFn, Scheduler } from './scheduler.js';
import { getSession, setSession } from './sessions.js';

export interface ScheduleAgentRunnerDeps {
  client: Client;
  config: Config;
  agentRunner: AgentRunner;
  scheduler: Scheduler;
  channelPolicies: Record<string, { deniedTools?: string[] }>;
}

/** スケジュールのエージェント型ジョブをDiscordチャンネルで実行する関数を作る */
export function createDiscordScheduleAgentRunner({
  client,
  config,
  agentRunner,
  scheduler,
  channelPolicies,
}: ScheduleAgentRunnerDeps): AgentRunFn {
  return async (prompt, channelId, options) => {
    const parentChannel = await client.channels.fetch(channelId);
    if (!parentChannel || !('send' in parentChannel)) {
      throw new Error(`Channel not found: ${channelId}`);
    }

    let channel = parentChannel;
    let threadId: string | undefined;
    if (options?.thread && !options.silent && 'threads' in parentChannel) {
      const threadName = options.scheduleLabel || 'スケジュール実行';
      const now = new Date();
      const timestamp = `${now.getMonth() + 1}/${now.getDate()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
      const thread = await (parentChannel as import('discord.js').TextChannel).threads.create({
        name: `${threadName} (${timestamp})`,
        autoArchiveDuration: 1440,
      });
      channel = thread;
      threadId = thread.id;
      console.log(`[scheduler] Created thread: ${thread.name} (${thread.id})`);
    }

    const redirectToThread = (text: string) => {
      if (!threadId) return text;
      return text.replace(new RegExp(`<#${channelId}>`, 'g'), `<#${threadId}>`);
    };
    // プロンプト内の !discord send コマンドを先に直接実行
    const promptCommands = extractDiscordSendFromPrompt(prompt);
    for (const cmd of promptCommands.commands) {
      const redirectedCmd = redirectToThread(cmd);
      console.log(
        `[scheduler] Executing discord command from prompt: ${redirectedCmd.slice(0, 80)}...`
      );
      await handleDiscordCommand(
        client,
        redirectedCmd,
        config.timezone,
        undefined,
        threadId || channelId,
        { enforceChannelId: threadId || channelId }
      );
    }

    const remainingPrompt = promptCommands.remaining.trim();
    if (!remainingPrompt) {
      console.log('[scheduler] Prompt contained only discord commands, skipping agent');
      return promptCommands.commands.map((c) => `✅ ${c.slice(0, 50)}`).join('\n');
    }

    const runnerChannelId = options?.isolated
      ? `${channelId}_isolated_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      : channelId;

    // スケジューラ実行時にチャンネルコンテキストを注入する
    // AIが !discord send でどのチャンネルIDを使うべきか知るために必要
    const channelContext = threadId
      ? `[実行チャンネル: <#${channelId}> / スレッド: <#${threadId}> — !discord send は <#${channelId}> 宛てに書くこと（スレッドへ自動リダイレクトされます）]`
      : `[実行チャンネル: <#${channelId}> — !discord send は <#${channelId}> 宛てに書くこと]`;
    const contextualPrompt = buildNikechanCorePrompt(
      'xangi-ops',
      `${channelContext}\n${remainingPrompt}`,
      { warn: true }
    );

    // チャンネルポリシーから deniedTools を取得し、必要ならワンショットランナーを使用
    const scheduleDeniedTools = channelPolicies[channelId]?.deniedTools ?? [];
    const scheduleRunner =
      scheduleDeniedTools.length > 0 && config.agent.backend === 'claude-code'
        ? new ClaudeCodeRunner(config.agent.config)
        : agentRunner;
    if (scheduleDeniedTools.length > 0 && config.agent.backend === 'claude-code') {
      console.log(
        `[scheduler] Using one-shot runner for channel ${channelId} (denied: ${scheduleDeniedTools.join(', ')})`
      );
    }

    try {
      const sessionId = options?.isolated ? undefined : getSession(channelId);
      const extraEnv = buildAgentExtraEnv({
        workdir: config.agent.config.workdir,
        entrypoint: 'scheduler',
        platform: 'discord',
        channelId,
        conversationId: threadId || channelId,
        scheduleId: options?.scheduleId,
      });
      const { result, sessionId: newSessionId } = await scheduleRunner.run(contextualPrompt, {
        skipPermissions: config.agent.config.skipPermissions ?? false,
        sessionId,
        channelId: runnerChannelId,
        disallowedTools: scheduleDeniedTools.length > 0 ? scheduleDeniedTools : undefined,
        extraEnv,
      });

      if (!options?.isolated) {
        setSession(channelId, newSessionId);
      } else if (threadId) {
        setSession(threadId, newSessionId);
      }

      const redirectedResult = redirectToThread(result);

      const effectiveChannelId = threadId || channelId;

      const schedulerConfig = { ...config.scheduler, timezone: config.timezone };
      const feedbackResults = await handleDiscordCommandsInResponse(
        client,
        config.timezone,
        redirectedResult,
        undefined,
        effectiveChannelId,
        undefined,
        (trimmed) => {
          const fakeMessage = { channel } as Message;
          return executeScheduleFromResponse(trimmed, fakeMessage, scheduler, schedulerConfig);
        },
        effectiveChannelId
      );

      // フィードバック結果があればエージェントに再注入
      if (feedbackResults.length > 0) {
        const feedbackPrompt = `あなたが実行したコマンドの結果が返ってきました。この情報を踏まえて、元の会話の文脈に沿ってユーザーに返答してください。\n\n${feedbackResults.join('\n\n')}`;
        console.log(
          `[scheduler] Re-injecting ${feedbackResults.length} feedback result(s) to agent`
        );
        const feedbackSession = options?.isolated ? newSessionId : getSession(channelId);
        const feedbackRun = await scheduleRunner.run(feedbackPrompt, {
          skipPermissions: config.agent.config.skipPermissions ?? false,
          sessionId: feedbackSession,
          channelId: runnerChannelId,
          disallowedTools: scheduleDeniedTools.length > 0 ? scheduleDeniedTools : undefined,
          extraEnv,
        });
        if (!options?.isolated) {
          setSession(channelId, feedbackRun.sessionId);
        } else if (threadId) {
          setSession(threadId, feedbackRun.sessionId);
        }
        await handleDiscordCommandsInResponse(
          client,
          config.timezone,
          redirectToThread(feedbackRun.result),
          undefined,
          effectiveChannelId,
          undefined,
          undefined,
          effectiveChannelId
        );
      }

      // 結果を送信
      const filePaths = extractFilePaths(result);
      const displayText = filePaths.length > 0 ? stripFilePaths(result) : result;
      const cleanedDisplay = stripCommandsFromDisplay(displayText).trim();

      const isSilent =
        !cleanedDisplay ||
        cleanedDisplay.includes('[SILENT]') ||
        (cleanedDisplay.length < 80 && /(?:quiet\s*hours|NO_SPEAK)/i.test(cleanedDisplay));
      if (options?.silent || (isSilent && filePaths.length === 0)) {
        return result;
      }

      const textChunks = splitMessage(cleanedDisplay, DISCORD_SAFE_LENGTH);
      const ch = channel as { send: (content: string) => Promise<unknown> };
      for (const chunk of textChunks) {
        await ch.send(chunk || '✅');
      }

      if (filePaths.length > 0) {
        await (
          channel as {
            send: (options: { files: { attachment: string }[] }) => Promise<unknown>;
          }
        ).send({
          files: filePaths.map((fp) => ({ attachment: fp })),
        });
      }

      return result;
    } catch (error) {
      if (options?.silent) throw error;
      const ch = channel as { send: (content: string) => Promise<unknown> };
      if (error instanceof Error && error.message === 'Request cancelled by user') {
        await ch.send('🛑 タスクを停止しました');
      } else {
        const errorMsg = error instanceof Error ? error.message : String(error);
        let errorDetail: string;
        if (errorMsg.includes('timed out')) {
          errorDetail = `⏱️ タイムアウトしました`;
        } else if (errorMsg.includes('Process exited unexpectedly')) {
          errorDetail = `💥 AIプロセスが予期せず終了しました`;
        } else if (errorMsg.includes('Circuit breaker')) {
          errorDetail = '🔌 AIプロセスが一時停止中です';
        } else {
          errorDetail = `❌ エラー: ${errorMsg.slice(0, 200)}`;
        }
        const meta: string[] = [];
        if (options?.scheduleId)
          meta.push(`schedule: ${options.scheduleLabel || options.scheduleId}`);
        const sid = getSession(channelId);
        if (sid) meta.push(`session: ${sid.slice(0, 8)}`);
        if (meta.length > 0) errorDetail += `\n\`[${meta.join(' | ')}]\``;
        await ch.send(errorDetail);
      }
      throw error;
    } finally {
      if (options?.isolated && runnerChannelId !== channelId) {
        agentRunner.destroy?.(runnerChannelId);
      }
    }
  };
}
