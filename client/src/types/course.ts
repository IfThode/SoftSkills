export type SourceType = 'pdf' | 'md';
export type DayNumberingMode = 'topic' | 'course';
export type CourseStatus =
  | 'draft'
  | 'generating'
  | 'ready'
  | 'active'
  | 'paused'
  | 'completed'
  | 'error';

export type LessonStatus =
  | 'planned'
  | 'generating'
  | 'ready'
  | 'sending'
  | 'delivered'
  | 'failed';

export type DeliveryMode =
  | 'scheduled'
  | 'manual_override'
  | 'manual_resend'
  | 'retry';

export type AiProvider = 'gemini' | 'groq';

export interface CourseTopic {
  id?: string;
  _key?: string;
  course_id?: string;
  course_topic_name: string;
  topic_slug: string;
  telegram_topic_name: string;
  message_thread_id: number | null;
  telegram_identifier?: string;
  sort_order?: number;
}

export interface Course {
  id: string;
  name: string;
  source_type: SourceType;
  original_filename: string;
  source_public_id?: string;
  source_url?: string;
  extracted_md_public_id?: string | null;
  extracted_md_url?: string | null;
  total_pages: number;
  start_page: number;
  end_page: number;
  total_days: number;
  daily_send_time: string;
  timezone: string;
  day_numbering_mode: DayNumberingMode;
  telegram_chat_id: string;
  telegram_group_name: string;
  status: CourseStatus;
  generation_progress: string | null;
  next_due_day: number | null;
  next_delivery_at: string | null;
  extraction_status: 'idle' | 'running' | 'done' | 'failed';
  extraction_progress: string;
  last_error: string | null;
  pdf_reading_seconds: number;
  pdf_last_read_at: string | null;
  reading_progress: number;
  total_reading_seconds: number;
  lessons_count: number;
  lessons_read_count: number;
  created_at: string;
  updated_at: string;
  topics: CourseTopic[];
}

export interface Lesson {
  id: string;
  course_id: string;
  topic_id: string;
  study_day: number;
  topic_day_number: number;
  filename: string;
  cloudinary_public_id: string | null;
  cloudinary_resource_type: string;
  cloudinary_url: string | null;
  has_content: boolean;
  title: string;
  source_pages: number[];
  outline_sections: string[];
  learning_objectives: string;
  markdown_content?: string;
  read_progress: number;
  reading_seconds: number;
  last_read_at: string | null;
  status: LessonStatus;
  delivery_mode: DeliveryMode | null;
  attempts: number;
  retry_count: number;
  next_retry_at: string | null;
  last_error: string | null;
  telegram_message_id: number | null;
  generated_at: string | null;
  delivered_at: string | null;
  course_topic_name: string;
  topic_slug: string;
  telegram_topic_name: string;
  message_thread_id: number | null;
}

export interface DeliveryLog {
  id: number;
  course_id: string;
  lesson_id: string | null;
  study_day: number;
  filename: string;
  telegram_chat_id: string;
  message_thread_id: number;
  trigger_type: DeliveryMode;
  status: 'delivered' | 'failed';
  telegram_message_id: number | null;
  error_message: string | null;
  attempted_at: string;
}

export interface TaskModelSetting {
  provider: AiProvider;
  model: string;
}

export interface HealthStatus {
  ok: boolean;
  geminiConfigured: boolean;
  geminiModel: string;
  groqConfigured?: boolean;
  groqModel?: string;
  chatSetting?: TaskModelSetting;
  generationSetting?: TaskModelSetting;
  supportedGeminiModels?: GroqModelOption[];
  supportedGroqModels?: GroqModelOption[];
  telegramConfigured: boolean;
  defaultTimezone: string;
}

export interface GroqModelOption {
  id: string;
  label: string;
}

export interface ProviderSummary {
  model: string;
  total: number;
  active: number;
  rateLimited: number;
  invalid: number;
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

export interface DetectedTopic {
  course_topic_name: string;
  topic_slug: string;
  rationale: string;
}

export type GeminiKeyStatus = 'active' | 'rate_limited' | 'invalid' | 'disabled';

export interface GeminiApiKeyInfo {
  id: string;
  provider: AiProvider;
  label: string;
  masked_key: string;
  source: 'env' | 'ui';
  status: GeminiKeyStatus;
  cooldown_until: string | null;
  consecutive_failures: number;
  total_requests: number;
  last_used_at: string | null;
  last_error: string | null;
  created_at: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'error';
  content: string;
  model?: string;
}

export interface AuthStatusInfo {
  authRequired: boolean;
  authConfigured: boolean;
  authenticated: boolean;
  username: string | null;
  envControlled: boolean;
}
