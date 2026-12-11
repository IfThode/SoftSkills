import type {
  AiProvider,
  AuthStatusInfo,
  ChatMessage,
  Course,
  CourseTopic,
  DayNumberingMode,
  DeliveryLog,
  DetectedTopic,
  GeminiApiKeyInfo,
  GroqModelOption,
  HealthStatus,
  Lesson,
  ProviderSummary,
  TaskModelSetting,
  TelegramGroupVerification,
} from '../types/course';

const AUTH_TOKEN_KEY = 'course-telegram-auth-token';

export function getStoredAuthToken(): string | null {
  try {
    return window.localStorage.getItem(AUTH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setStoredAuthToken(token: string): void {
  try {
    window.localStorage.setItem(AUTH_TOKEN_KEY, token);
  } catch {
    // Ignore storage quota errors
  }
}

export function clearStoredAuthToken(): void {
  try {
    window.localStorage.removeItem(AUTH_TOKEN_KEY);
  } catch {
    // Ignore storage errors
  }
}

function withAuthHeaders(headersInit?: HeadersInit): Headers {
  const headers = new Headers(headersInit);
  const token = getStoredAuthToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

function appendAuthQuery(urlStr: string): string {
  const token = getStoredAuthToken();
  if (!token) return urlStr;
  const sep = urlStr.includes('?') ? '&' : '?';
  return `${urlStr}${sep}token=${encodeURIComponent(token)}`;
}

function resolveApiBaseUrl(rawValue: string | undefined): string {
  const trimmed = (rawValue || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';

  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`;

  try {
    const parsed = new URL(withScheme);
    const isLocalHost =
      parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
    if (
      typeof window !== 'undefined' &&
      window.location.protocol === 'https:' &&
      parsed.protocol === 'http:' &&
      !isLocalHost
    ) {
      parsed.protocol = 'https:';
    }
    return parsed.origin;
  } catch {
    return trimmed;
  }
}

const API_BASE_URL = resolveApiBaseUrl(import.meta.env.VITE_API_BASE_URL);

function apiUrl(endpointPath: string): string {
  return `${API_BASE_URL}${endpointPath}`;
}

export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildNetworkError(endpointPath: string): ApiError {
  if (API_BASE_URL) {
    return new ApiError(
      `Cannot connect to backend (${API_BASE_URL}) for ${endpointPath}. If the Render free tier was sleeping, wait 30-50 seconds and refresh; otherwise verify Render status and CORS_ALLOWED_ORIGINS.`,
      0
    );
  }
  const isRemoteHttps =
    typeof window !== 'undefined' &&
    window.location.protocol === 'https:' &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1';
  if (isRemoteHttps) {
    return new ApiError(
      'VITE_API_BASE_URL is not configured in Vercel Environment Variables. Set it to your Render backend URL and redeploy.',
      0
    );
  }
  return new ApiError(
    `Cannot reach local backend API (${endpointPath}). Start both backend and frontend with "npm run dev".`,
    0
  );
}

async function requestJson<T>(
  endpointPath: string,
  init?: RequestInit
): Promise<T> {
  const method = (init?.method || 'GET').toUpperCase();
  const maxAttempts = method === 'GET' ? 3 : 1;
  let response: Response | null = null;

  const fetchInit: RequestInit = {
    ...init,
    headers: withAuthHeaders(init?.headers),
  };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      response = await fetch(apiUrl(endpointPath), fetchInit);
    } catch {
      if (attempt < maxAttempts) {
        await waitMs(attempt * 2000);
        continue;
      }
      throw buildNetworkError(endpointPath);
    }

    if (
      attempt < maxAttempts &&
      (response.status === 502 ||
        response.status === 503 ||
        response.status === 504)
    ) {
      await waitMs(attempt * 2000);
      continue;
    }

    break;
  }

  if (!response) {
    throw buildNetworkError(endpointPath);
  }

  const rawText = await response.text();
  let payload: unknown = null;
  if (rawText) {
    try {
      payload = JSON.parse(rawText);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    if (
      response.status === 401 &&
      !endpointPath.startsWith('/api/auth/login') &&
      typeof window !== 'undefined'
    ) {
      window.dispatchEvent(new CustomEvent('ctg:auth-required'));
    }
    const payloadError = (payload as { error?: string } | null)?.error;
    if (payloadError) {
      throw new ApiError(payloadError, response.status);
    }
    if (response.status === 500 && !API_BASE_URL && !rawText.trim()) {
      throw new ApiError(
        'Local backend server (port 3001) returned HTTP 500 because it is not reachable. Start both servers with "npm run dev".',
        500
      );
    }
    throw new ApiError(`Request failed with HTTP ${response.status}`, response.status);
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (
    payload === null &&
    (contentType.includes('text/html') ||
      rawText.trimStart().startsWith('<!doctype html'))
  ) {
    throw new ApiError(
      'Frontend received HTML instead of API JSON. Set VITE_API_BASE_URL in Vercel Environment Variables to your Render backend URL and redeploy.',
      502
    );
  }

  return payload as T;
}

export const api = {
  getAuthStatus(): Promise<AuthStatusInfo> {
    return requestJson<AuthStatusInfo>('/api/auth/status');
  },

  login(
    username: string,
    password: string
  ): Promise<{
    token: string;
    username: string;
    authRequired: boolean;
    authConfigured: boolean;
    authenticated: boolean;
    createdInitial: boolean;
  }> {
    return requestJson('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
  },

  logout(): Promise<{ ok: boolean }> {
    return requestJson('/api/auth/logout', { method: 'POST' });
  },

  getHealth(): Promise<HealthStatus> {
    return requestJson<HealthStatus>('/api/health');
  },

  listCourses(): Promise<{ courses: Course[] }> {
    return requestJson<{ courses: Course[] }>('/api/courses');
  },

  async uploadCourse(file: File, name?: string): Promise<{ course: Course }> {
    const form = new FormData();
    form.append('file', file);
    if (name && name.trim()) {
      form.append('name', name.trim());
    }
    return requestJson<{ course: Course }>('/api/courses/upload', {
      method: 'POST',
      body: form,
    });
  },

  getCourseDetail(courseId: string): Promise<{
    course: Course;
    lessons: Lesson[];
    deliveryLogs: DeliveryLog[];
  }> {
    return requestJson(`/api/courses/${encodeURIComponent(courseId)}`);
  },

  getCoursePdfUrl(courseId: string): string {
    return appendAuthQuery(apiUrl(`/api/courses/${encodeURIComponent(courseId)}/pdf`));
  },

  recordCoursePdfReading(
    courseId: string,
    payload: { delta_seconds: number },
    options?: { keepalive?: boolean }
  ): Promise<{ course: Course }> {
    return requestJson(`/api/courses/${encodeURIComponent(courseId)}/pdf-reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: options?.keepalive,
    });
  },

  async fetchCoursePdfBlob(
    courseId: string,
    signal?: AbortSignal
  ): Promise<Blob> {
    const endpointPath = `/api/courses/${encodeURIComponent(courseId)}/pdf`;
    let response: Response | null = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        response = await fetch(apiUrl(endpointPath), {
          signal,
          headers: withAuthHeaders(),
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        if (attempt < 3) {
          await waitMs(attempt * 2000);
          continue;
        }
        throw buildNetworkError(endpointPath);
      }

      if (
        attempt < 3 &&
        (response.status === 502 ||
          response.status === 503 ||
          response.status === 504)
      ) {
        await waitMs(attempt * 2000);
        continue;
      }
      break;
    }

    if (!response) {
      throw buildNetworkError(endpointPath);
    }

    if (!response.ok) {
      const rawText = await response.text().catch(() => '');
      let payloadError: string | undefined;
      if (rawText) {
        try {
          payloadError = (JSON.parse(rawText) as { error?: string })?.error;
        } catch {
          payloadError = undefined;
        }
      }
      throw new ApiError(
        payloadError || `Failed to load PDF (HTTP ${response.status})`,
        response.status
      );
    }

    const buffer = await response.arrayBuffer();
    return new Blob([buffer], { type: 'application/pdf' });
  },

  updateCourseConfig(
    courseId: string,
    payload: {
      name: string;
      start_page: number;
      end_page: number;
      total_days: number;
      daily_send_time: string;
      timezone: string;
      next_delivery_date?: string;
      next_delivery_time?: string;
      next_due_day?: number | null;
      day_numbering_mode: DayNumberingMode;
      telegram_chat_id: string;
      telegram_group_name: string;
      topics: CourseTopic[];
    }
  ): Promise<{ course: Course }> {
    return requestJson<{ course: Course }>(
      `/api/courses/${encodeURIComponent(courseId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
  },

  overrideCourseSchedule(
    courseId: string,
    payload: {
      next_delivery_date?: string;
      next_delivery_time?: string;
      daily_send_time?: string;
      timezone?: string;
      next_due_day?: number | null;
    }
  ): Promise<{ course: Course }> {
    return requestJson<{ course: Course }>(
      `/api/courses/${encodeURIComponent(courseId)}/schedule`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    );
  },

  detectTopics(courseId: string): Promise<{
    topics?: DetectedTopic[];
    extracting?: boolean;
    progress?: string;
  }> {
    return requestJson(
      `/api/courses/${encodeURIComponent(courseId)}/detect-topics`,
      { method: 'POST' }
    );
  },

  startCourse(
    courseId: string,
    options: { sendFirstDayImmediately: boolean; regenerateAll?: boolean }
  ): Promise<{ course: Course; generating: boolean }> {
    return requestJson<{ course: Course; generating: boolean }>(
      `/api/courses/${encodeURIComponent(courseId)}/start`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(options),
      }
    );
  },

  getPdfExtractionStatus(courseId: string): Promise<{
    status: 'idle' | 'running' | 'done' | 'failed';
    progress: string;
    total: number;
    done: number;
    failedPages: number[];
    pages: Array<{
      page_number: number;
      status: 'pending' | 'extracted' | 'ocr_needed' | 'ocr_done' | 'failed';
      method: 'text' | 'ocr';
      quality_score: number | null;
      error: string | null;
    }>;
  }> {
    return requestJson(`/api/courses/${encodeURIComponent(courseId)}/extraction-status`);
  },

  retryFailedPdfPages(courseId: string): Promise<{
    retriedCount: number;
    extraction_status: 'running';
  }> {
    return requestJson(
      `/api/courses/${encodeURIComponent(courseId)}/extraction-status/retry-failed`,
      { method: 'POST' }
    );
  },

  pauseCourse(courseId: string): Promise<{ course: Course }> {
    return requestJson<{ course: Course }>(
      `/api/courses/${encodeURIComponent(courseId)}/pause`,
      { method: 'POST' }
    );
  },

  resumeCourse(courseId: string): Promise<{ course: Course }> {
    return requestJson<{ course: Course }>(
      `/api/courses/${encodeURIComponent(courseId)}/resume`,
      { method: 'POST' }
    );
  },

  deleteCourse(courseId: string): Promise<{ deleted: boolean }> {
    return requestJson<{ deleted: boolean }>(
      `/api/courses/${encodeURIComponent(courseId)}`,
      { method: 'DELETE' }
    );
  },

  deleteCourseLessons(courseId: string): Promise<{
    deletedCount: number;
    course: Course | null;
    lessons: Lesson[];
  }> {
    return requestJson(
      `/api/courses/${encodeURIComponent(courseId)}/lessons`,
      { method: 'DELETE' }
    );
  },

  clearCourseReadingActivity(
    courseId: string,
    scope: 'pdf' | 'all' = 'all'
  ): Promise<{ course: Course; lessons: Lesson[] }> {
    return requestJson(
      `/api/courses/${encodeURIComponent(courseId)}/reading?scope=${scope}`,
      { method: 'DELETE' }
    );
  },

  clearCourseDeliveryLogs(courseId: string): Promise<{ deletedCount: number }> {
    return requestJson(
      `/api/courses/${encodeURIComponent(courseId)}/delivery-logs`,
      { method: 'DELETE' }
    );
  },

  deleteDeliveryLog(
    courseId: string,
    logId: number
  ): Promise<{ deleted: boolean }> {
    return requestJson(
      `/api/courses/${encodeURIComponent(courseId)}/delivery-logs/${logId}`,
      { method: 'DELETE' }
    );
  },

  deleteLesson(lessonId: string): Promise<{
    deleted: boolean;
    course: Course | null;
    lessons: Lesson[];
  }> {
    return requestJson(`/api/lessons/${encodeURIComponent(lessonId)}`, {
      method: 'DELETE',
    });
  },

  clearLessonReadingActivity(
    lessonId: string
  ): Promise<{ lesson: Lesson; course: Course | null }> {
    return requestJson(`/api/lessons/${encodeURIComponent(lessonId)}/reading`, {
      method: 'DELETE',
    });
  },

  regenerateLesson(lessonId: string): Promise<{ lesson: Lesson }> {
    return requestJson<{ lesson: Lesson }>(
      `/api/lessons/${encodeURIComponent(lessonId)}/regenerate`,
      { method: 'POST' }
    );
  },

  getLessonContent(
    lessonId: string
  ): Promise<{ lesson: Lesson; markdown_content: string }> {
    return requestJson(
      `/api/lessons/${encodeURIComponent(lessonId)}/content`
    );
  },

  getLessonMarkdownUrl(lessonId: string): string {
    return appendAuthQuery(
      apiUrl(`/api/lessons/${encodeURIComponent(lessonId)}/markdown`)
    );
  },

  recordLessonReading(
    lessonId: string,
    payload: {
      read_progress?: number;
      delta_seconds?: number;
      allow_decrease?: boolean;
    },
    options?: { keepalive?: boolean }
  ): Promise<{ lesson: Lesson; course: Course | null }> {
    return requestJson(`/api/lessons/${encodeURIComponent(lessonId)}/reading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      keepalive: options?.keepalive,
    });
  },

  sendLessonNow(lessonId: string): Promise<{
    ok: boolean;
    lesson: Lesson;
    course: Course;
    deliveryLogs: DeliveryLog[];
  }> {
    return requestJson(`/api/lessons/${encodeURIComponent(lessonId)}/send-now`, {
      method: 'POST',
    });
  },

  resendLesson(lessonId: string): Promise<{
    ok: boolean;
    lesson: Lesson;
    course: Course;
    deliveryLogs: DeliveryLog[];
  }> {
    return requestJson(`/api/lessons/${encodeURIComponent(lessonId)}/resend`, {
      method: 'POST',
    });
  },

  sendDayNow(
    courseId: string,
    studyDay: number
  ): Promise<{
    course: Course;
    lessons: Lesson[];
    deliveryLogs: DeliveryLog[];
  }> {
    return requestJson(
      `/api/lessons/course/${encodeURIComponent(courseId)}/send-day/${studyDay}`,
      { method: 'POST' }
    );
  },

  verifyTelegramGroup(
    chatId: string
  ): Promise<{ verification: TelegramGroupVerification }> {
    return requestJson('/api/telegram/verify-group', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId }),
    });
  },

  listGeminiKeys(): Promise<{
    keys: GeminiApiKeyInfo[];
    model: string;
    groqModel: string;
    chatSetting: TaskModelSetting;
    generationSetting: TaskModelSetting;
    supportedGeminiModels: GroqModelOption[];
    supportedGroqModels: GroqModelOption[];
    providers: {
      gemini: ProviderSummary;
      groq: ProviderSummary;
    };
  }> {
    return requestJson('/api/ai-keys');
  },

  updateAiSettings(
    settings:
      | string
      | {
          groqModel?: string;
          geminiModel?: string;
          chatProvider?: AiProvider;
          chatModel?: string;
          generationProvider?: AiProvider;
          generationModel?: string;
        }
  ): Promise<{
    model: string;
    groqModel: string;
    chatSetting: TaskModelSetting;
    generationSetting: TaskModelSetting;
    supportedGeminiModels: GroqModelOption[];
    supportedGroqModels: GroqModelOption[];
    providers: {
      gemini: ProviderSummary;
      groq: ProviderSummary;
    };
  }> {
    const body = typeof settings === 'string' ? { groqModel: settings } : settings;
    return requestJson('/api/ai-keys/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  },

  addGeminiKey(
    apiKey: string,
    label?: string,
    provider: AiProvider = 'gemini'
  ): Promise<{ key: GeminiApiKeyInfo; warning: string | null }> {
    return requestJson('/api/ai-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider, apiKey, label }),
    });
  },

  testGeminiKey(
    id: string
  ): Promise<{ key: GeminiApiKeyInfo | null; warning: string | null }> {
    return requestJson(`/api/ai-keys/${encodeURIComponent(id)}/test`, {
      method: 'POST',
    });
  },

  deleteGeminiKey(id: string): Promise<{ deleted: boolean }> {
    return requestJson(`/api/ai-keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  sendAiChat(params: {
    message: string;
    history: Array<Pick<ChatMessage, 'role' | 'content'>>;
    courseId?: string | null;
  }): Promise<{ reply: string; provider?: AiProvider; model?: string }> {
    return requestJson('/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
  },
};
