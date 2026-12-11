import { env } from '../config/env.js';
import {
  normalizeTelegramGroupChatId,
  validateMessageThreadId,
} from './telegramIdentifier.js';

const GLOBAL_SEND_GAP_MS = 100;
const GROUP_SEND_GAP_MS = 3000;
let globalNextSendAt = 0;
const groupNextSendAt = new Map<string, number>();

async function waitForSendCapacity(chatId: string): Promise<void> {
  const now = Date.now();
  const allowedAt = Math.max(
    now,
    globalNextSendAt,
    groupNextSendAt.get(chatId) || 0
  );
  globalNextSendAt = allowedAt + GLOBAL_SEND_GAP_MS;
  groupNextSendAt.set(chatId, allowedAt + GROUP_SEND_GAP_MS);
  if (allowedAt > now) {
    await new Promise((resolve) => setTimeout(resolve, allowedAt - now));
  }
}

export class TelegramDeliveryError extends Error {
  readonly statusCode: number | null;
  readonly retryable: boolean;
  readonly retryAfterSeconds: number | null;

  constructor(
    message: string,
    opts: {
      statusCode?: number | null;
      retryable?: boolean;
      retryAfterSeconds?: number | null;
    } = {}
  ) {
    super(message);
    this.name = 'TelegramDeliveryError';
    this.statusCode = opts.statusCode ?? null;
    this.retryable = opts.retryable ?? false;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
  }
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
  };
}

function requireBotToken(): string {
  if (!env.telegramBotToken) {
    throw new TelegramDeliveryError(
      'TELEGRAM_BOT_TOKEN is not configured in environment variables.',
      { retryable: false }
    );
  }
  return env.telegramBotToken;
}

async function callTelegram<T>(
  method: string,
  body: FormData | Record<string, unknown>,
  timeoutMs: number = 30000
): Promise<T> {
  const token = requireBotToken();
  const url = `https://api.telegram.org/bot${token}/${method}`;

  const isFormData = body instanceof FormData;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: isFormData ? undefined : { 'Content-Type': 'application/json' },
      body: isFormData ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = rawMessage.split(token).join('[redacted]');
    throw new TelegramDeliveryError(`Telegram request failed: ${message}`, {
      retryable: true,
    });
  }

  let data: TelegramApiResponse<T>;
  try {
    data = (await response.json()) as TelegramApiResponse<T>;
  } catch {
    throw new TelegramDeliveryError(
      `Telegram returned non-JSON response (HTTP ${response.status}).`,
      {
        statusCode: response.status,
        retryable: response.status >= 500 || response.status === 429,
      }
    );
  }

  if (!response.ok || !data.ok || data.result === undefined) {
    const code = data.error_code ?? response.status;
    const retryAfter = data.parameters?.retry_after ?? null;
    const retryable = code === 429 || code >= 500;
    throw new TelegramDeliveryError(
      `Telegram API error (${code}): ${data.description || 'Unknown error'}`,
      {
        statusCode: code,
        retryable,
        retryAfterSeconds: retryAfter,
      }
    );
  }

  return data.result;
}

export interface TelegramBotInfo {
  id: number;
  username: string;
  first_name: string;
}

export async function getTelegramBotInfo(): Promise<TelegramBotInfo> {
  return callTelegram<TelegramBotInfo>('getMe', {}, 15000);
}

export interface TelegramGroupVerification {
  chatId: string;
  title: string;
  type: string;
  isForum: boolean;
  botStatus: string | null;
  isBotAdmin: boolean;
  botUsername: string;
}

export async function verifyTelegramForumGroup(
  chatId: string
): Promise<TelegramGroupVerification> {
  let normalizedChatId: string;
  try {
    normalizedChatId = normalizeTelegramGroupChatId(chatId);
  } catch (err) {
    throw new TelegramDeliveryError(
      err instanceof Error ? err.message : 'Invalid Telegram Group Chat ID.'
    );
  }

  const [me, chat] = await Promise.all([
    getTelegramBotInfo(),
    callTelegram<{
      id: number;
      title?: string;
      type: string;
      is_forum?: boolean;
    }>('getChat', { chat_id: normalizedChatId }, 15000),
  ]);

  let botStatus: string | null = null;
  let isBotAdmin = false;
  try {
    const member = await callTelegram<{ status: string }>(
      'getChatMember',
      { chat_id: normalizedChatId, user_id: me.id },
      15000
    );
    botStatus = member.status;
    isBotAdmin =
      member.status === 'administrator' || member.status === 'creator';
  } catch {
    botStatus = null;
  }

  return {
    chatId: String(chat.id),
    title: chat.title || String(chat.id),
    type: chat.type,
    isForum: Boolean(chat.is_forum),
    botStatus,
    isBotAdmin,
    botUsername: me.username,
  };
}

/**
 * Validates that a Telegram forum topic ID is a strict integer > 1.
 * In Telegram forum supergroups, message_thread_id=1 or omitted targets General discussion.
 */
export function assertValidTopicThreadId(
  threadId: unknown,
  label: string = 'Telegram topic'
): number {
  try {
    return validateMessageThreadId(threadId, label);
  } catch (err) {
    throw new TelegramDeliveryError(
      err instanceof Error ? err.message : `Invalid message_thread_id for ${label}.`
    );
  }
}

export async function sendLessonDocument(params: {
  chatId: string;
  messageThreadId: number;
  filename: string;
  markdownContent: string;
  timeoutMs?: number;
}): Promise<{ messageId: number }> {
  let chatId: string;
  try {
    chatId = normalizeTelegramGroupChatId(params.chatId);
  } catch (err) {
    throw new TelegramDeliveryError(
      err instanceof Error ? err.message : 'Telegram Group Chat ID is invalid.'
    );
  }

  const threadId = assertValidTopicThreadId(
    params.messageThreadId,
    params.filename
  );

  if (!params.markdownContent.trim()) {
    throw new TelegramDeliveryError(
      `Lesson ${params.filename} has empty Markdown content.`
    );
  }

  await waitForSendCapacity(chatId);

  // Strictly deliver ONLY the generated Markdown document to the mapped forum topic.
  // No caption, no status messages, no extra announcements.
  const form = new FormData();
  form.append('chat_id', chatId);
  form.append('message_thread_id', String(threadId));
  const blob = new Blob([params.markdownContent], {
    type: 'text/markdown; charset=utf-8',
  });
  form.append('document', blob, params.filename);

  const sent = await callTelegram<{ message_id: number }>(
    'sendDocument',
    form,
    params.timeoutMs ?? 45000
  );

  return { messageId: sent.message_id };
}
