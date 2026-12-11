import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
import type { Course, CourseTopic, DayNumberingMode } from '../../types/course';
import { extractLocalDateInput } from '../../utils/schedule';
import { parseTopicFieldInput } from '../../utils/telegramIdentifier';
import { CourseScheduleCard } from './CourseScheduleCard';
import { TelegramGroupCard } from './TelegramGroupCard';

interface CourseSetupProps {
  course: Course;
  onCourseUpdated: (course: Course) => void;
  onNotify: (kind: 'success' | 'error' | 'info', message: string) => void;
}

function withRowKeys(items: CourseTopic[]): CourseTopic[] {
  return items.map((item, idx) => ({
    ...item,
    _key: item.id || item._key || `topic_${idx}_${item.topic_slug || 'row'}`,
    telegram_identifier:
      item.telegram_identifier !== undefined
        ? item.telegram_identifier
        : item.message_thread_id !== null
          ? String(item.message_thread_id)
          : '',
  }));
}

function serializeTopics(items: CourseTopic[]): string {
  return JSON.stringify(
    items.map((t) => ({
      id: t.id || '',
      course_topic_name: t.course_topic_name,
      topic_slug: t.topic_slug,
      telegram_topic_name: t.telegram_topic_name,
      message_thread_id: t.message_thread_id,
      telegram_identifier: t.telegram_identifier ?? '',
    }))
  );
}

export function CourseSetup({
  course,
  onCourseUpdated,
  onNotify,
}: CourseSetupProps) {
  const [name, setName] = useState(course.name);
  const [startPage, setStartPage] = useState(course.start_page);
  const [endPage, setEndPage] = useState(course.end_page);
  const [totalDays, setTotalDays] = useState(course.total_days);
  const [nextDeliveryDate, setNextDeliveryDate] = useState(() =>
    course.next_delivery_at
      ? extractLocalDateInput(course.next_delivery_at, course.timezone)
      : ''
  );
  const [dailySendTime, setDailySendTime] = useState(course.daily_send_time);
  const [timezone, setTimezone] = useState(course.timezone);
  const [dayNumberingMode, setDayNumberingMode] = useState<DayNumberingMode>(
    course.day_numbering_mode
  );
  const [telegramChatId, setTelegramChatId] = useState(course.telegram_chat_id);
  const [telegramGroupName, setTelegramGroupName] = useState(
    course.telegram_group_name
  );
  const [topics, setTopics] = useState<CourseTopic[]>(() =>
    withRowKeys(course.topics)
  );
  const [isSaving, setIsSaving] = useState(false);
  const [isDetecting, setIsDetecting] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);

  const saveLockRef = useRef(false);
  const detectLockRef = useRef(false);
  const verifyLockRef = useRef(false);

  useEffect(() => {
    setName(course.name);
    setStartPage(course.start_page);
    setEndPage(course.end_page);
    setTotalDays(course.total_days);
    setNextDeliveryDate(
      course.next_delivery_at
        ? extractLocalDateInput(course.next_delivery_at, course.timezone)
        : ''
    );
    setDailySendTime(course.daily_send_time);
    setTimezone(course.timezone);
    setDayNumberingMode(course.day_numbering_mode);
    setTelegramChatId(course.telegram_chat_id);
    setTelegramGroupName(course.telegram_group_name);
    setTopics(withRowKeys(course.topics));
  }, [course]);

  const initialDate = useMemo(
    () =>
      course.next_delivery_at
        ? extractLocalDateInput(course.next_delivery_at, course.timezone)
        : '',
    [course.next_delivery_at, course.timezone]
  );

  const isDirty = useMemo(() => {
    if (name !== course.name) return true;
    if (Number(startPage) !== course.start_page) return true;
    if (Number(endPage) !== course.end_page) return true;
    if (Number(totalDays) !== course.total_days) return true;
    if (nextDeliveryDate !== initialDate) return true;
    if (dailySendTime !== course.daily_send_time) return true;
    if (timezone !== course.timezone) return true;
    if (dayNumberingMode !== course.day_numbering_mode) return true;
    if (telegramChatId !== course.telegram_chat_id) return true;
    if (telegramGroupName !== course.telegram_group_name) return true;
    if (serializeTopics(topics) !== serializeTopics(withRowKeys(course.topics))) {
      return true;
    }
    return false;
  }, [
    course,
    dailySendTime,
    dayNumberingMode,
    endPage,
    initialDate,
    name,
    nextDeliveryDate,
    startPage,
    telegramChatId,
    telegramGroupName,
    timezone,
    topics,
    totalDays,
  ]);

  function handleTopicsChange(nextTopics: CourseTopic[]) {
    setTopics(nextTopics);
    if (!telegramChatId.trim()) {
      for (const t of nextTopics) {
        if (t.telegram_identifier) {
          const parsed = parseTopicFieldInput(t.telegram_identifier);
          if (parsed.valid && parsed.chatId) {
            setTelegramChatId(parsed.chatId);
            break;
          }
        }
      }
    }
  }

  const buildPayload = () => ({
    name,
    start_page: Number(startPage),
    end_page: Number(endPage),
    total_days: Number(totalDays),
    daily_send_time: dailySendTime,
    timezone,
    ...(nextDeliveryDate
      ? {
          next_delivery_date: nextDeliveryDate,
          next_delivery_time: dailySendTime,
        }
      : {}),
    day_numbering_mode: dayNumberingMode,
    telegram_chat_id: telegramChatId,
    telegram_group_name: telegramGroupName,
    topics: topics.map(({ _key: _unused, ...rest }) => rest),
  });

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (saveLockRef.current || course.status === 'generating') return;
    saveLockRef.current = true;
    setIsSaving(true);

    try {
      const { course: updated } = await api.updateCourseConfig(
        course.id,
        buildPayload()
      );
      onCourseUpdated(updated);
      onNotify('success', 'Configuration saved.');
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Failed to save configuration.'
      );
    } finally {
      saveLockRef.current = false;
      setIsSaving(false);
    }
  }

  async function handleDetectTopics() {
    if (detectLockRef.current || course.status === 'generating') return;
    detectLockRef.current = true;
    setIsDetecting(true);

    try {
      await api.updateCourseConfig(course.id, buildPayload());
      const detection = await api.detectTopics(course.id);
      if (detection.extracting) {
        const detail = await api.getCourseDetail(course.id);
        onCourseUpdated(detail.course);
        onNotify(
          'info',
          'PDF extraction was queued. Topic detection will be available when its pages finish.'
        );
        return;
      }
      const detected = detection.topics || [];
      const existingBySlug = new Map(topics.map((t) => [t.topic_slug, t]));
      const merged: CourseTopic[] = detected.map((d, idx) => {
        const prev = existingBySlug.get(d.topic_slug);
        return {
          id: prev?.id,
          _key: prev?._key || `detected_${idx}_${d.topic_slug}`,
          course_topic_name: d.course_topic_name,
          topic_slug: d.topic_slug,
          telegram_topic_name: prev?.telegram_topic_name || '',
          message_thread_id: prev?.message_thread_id ?? null,
          telegram_identifier:
            prev?.telegram_identifier ??
            (prev?.message_thread_id ? String(prev.message_thread_id) : ''),
        };
      });
      setTopics(merged);
      onNotify(
        'info',
        `Detected ${merged.length} topics from pages ${startPage}-${endPage}.`
      );
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Topic detection failed.'
      );
    } finally {
      detectLockRef.current = false;
      setIsDetecting(false);
    }
  }

  async function handleVerifyGroup() {
    if (verifyLockRef.current || course.status === 'generating') return;
    if (!telegramChatId.trim()) {
      onNotify('error', 'Enter a Telegram Group ID first.');
      return;
    }
    verifyLockRef.current = true;
    setIsVerifying(true);

    try {
      const { verification: res } = await api.verifyTelegramGroup(telegramChatId);
      setTelegramChatId(res.chatId);
      if (!telegramGroupName.trim() && res.title) {
        setTelegramGroupName(res.title);
      }
      if (!res.isForum) {
        onNotify(
          'error',
          `Group "${res.title}" does not have Topics enabled.`
        );
      } else if (!res.isBotAdmin) {
        onNotify(
          'error',
          `Bot @${res.botUsername} is not an administrator in "${res.title}".`
        );
      } else {
        onNotify('success', `Group "${res.title}" is ready.`);
      }
    } catch (err) {
      onNotify(
        'error',
        err instanceof Error ? err.message : 'Telegram group check failed.'
      );
    } finally {
      verifyLockRef.current = false;
      setIsVerifying(false);
    }
  }

  const isLocked = course.status === 'generating';

  return (
    <form id="course-setup-form" className="panel-stack" onSubmit={handleSave}>
      <CourseScheduleCard
        course={course}
        name={name}
        startPage={startPage}
        endPage={endPage}
        totalDays={totalDays}
        nextDeliveryDate={nextDeliveryDate}
        dailySendTime={dailySendTime}
        timezone={timezone}
        dayNumberingMode={dayNumberingMode}
        isLocked={isLocked}
        isSaving={isSaving}
        isDirty={isDirty}
        onChangeName={setName}
        onChangeStartPage={setStartPage}
        onChangeEndPage={setEndPage}
        onChangeTotalDays={setTotalDays}
        onChangeNextDeliveryDate={setNextDeliveryDate}
        onChangeDailySendTime={setDailySendTime}
        onChangeTimezone={setTimezone}
        onChangeDayNumberingMode={setDayNumberingMode}
      />

      <TelegramGroupCard
        telegramChatId={telegramChatId}
        telegramGroupName={telegramGroupName}
        topics={topics}
        isVerifying={isVerifying}
        isDetecting={isDetecting}
        isLocked={isLocked || isSaving}
        onChangeChatId={setTelegramChatId}
        onChangeGroupName={setTelegramGroupName}
        onVerifyGroup={handleVerifyGroup}
        onDetectTopics={handleDetectTopics}
        onChangeTopics={handleTopicsChange}
      />
    </form>
  );
}
