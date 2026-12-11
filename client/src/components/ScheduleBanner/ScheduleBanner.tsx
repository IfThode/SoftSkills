import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpenCheck,
  Calendar,
  CalendarClock,
  Check,
  Clock,
  FileText,
  Loader2,
  MoreHorizontal,
  Pause,
  Play,
  RefreshCw,
  Send,
  Timer,
  Trash2,
  X,
} from 'lucide-react';
import type { PendingCourseAction } from '../../hooks/useCourseWorkspace';
import type { Course } from '../../types/course';
import { formatHoursMinutes } from '../../utils/readingTime';
import {
  extractLocalDateInput,
  extractLocalTimeInput,
  formatCountdown,
  formatDateTimeInZone,
} from '../../utils/schedule';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { CourseStatusBadge } from '../StatusBadge/StatusBadge';

interface ScheduleBannerProps {
  course: Course;
  lessonCount: number;
  deliveredCount: number;
  pendingAction: PendingCourseAction;
  onStart: (sendFirstImmediately: boolean, regenerateAll?: boolean) => void;
  onRetryFailedExtraction: () => void;
  onPause: () => void;
  onResume: () => void;
  onSendDueDayNow: (studyDay: number) => void;
  onOverrideSchedule: (payload: {
    next_delivery_date?: string;
    next_delivery_time?: string;
    daily_send_time?: string;
    timezone?: string;
    next_due_day?: number | null;
  }) => Promise<boolean>;
  onCountdownDue?: () => void;
  onDeleteCourse: () => void;
}

function formatNextStripDate(iso: string | null | undefined, timeZone: string): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) {
    return '—';
  }
  return formatDateTimeInZone(iso, timeZone);
}

function formatAccessibleMinuteCountdown(
  targetIso: string | null | undefined,
  minuteBucket: number
): string {
  if (!targetIso || !Number.isFinite(Date.parse(targetIso))) {
    return 'Next delivery not scheduled';
  }
  const diffMs = Date.parse(targetIso) - minuteBucket * 60000;
  if (diffMs <= 0) return 'Next delivery due now';
  const totalMinutes = Math.max(1, Math.round(diffMs / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const mins = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} ${days === 1 ? 'day' : 'days'}`);
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? 'hour' : 'hours'}`);
  if (mins > 0 || parts.length === 0) parts.push(`${mins} ${mins === 1 ? 'minute' : 'minutes'}`);
  return `Next delivery in ${parts.join(', ')}`;
}

export function ScheduleBanner({
  course,
  lessonCount,
  deliveredCount,
  pendingAction,
  onStart,
  onRetryFailedExtraction,
  onPause,
  onResume,
  onSendDueDayNow,
  onOverrideSchedule,
  onCountdownDue,
  onDeleteCourse,
}: ScheduleBannerProps) {
  const [sendFirstNow, setSendFirstNow] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [isEditingSchedule, setIsEditingSchedule] = useState(false);
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);

  const [editDate, setEditDate] = useState(() =>
    extractLocalDateInput(course.next_delivery_at, course.timezone)
  );
  const [editTime, setEditTime] = useState(() =>
    extractLocalTimeInput(
      course.next_delivery_at,
      course.timezone,
      course.daily_send_time
    )
  );
  const [editTimezone, setEditTimezone] = useState(course.timezone);
  const [editDueDay, setEditDueDay] = useState<string>(
    course.next_due_day ? String(course.next_due_day) : ''
  );

  useEffect(() => {
    function onScheduleHotkey() {
      if (
        course.status !== 'completed' &&
        course.status !== 'generating' &&
        pendingAction === null
      ) {
        setIsEditingSchedule((v) => !v);
      }
    }
    window.addEventListener('ctg:toggle-schedule', onScheduleHotkey);
    return () => window.removeEventListener('ctg:toggle-schedule', onScheduleHotkey);
  }, [course.status, pendingAction]);

  const dueNotifiedForRef = useRef<string | null>(null);
  const menuWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setEditDate(extractLocalDateInput(course.next_delivery_at, course.timezone));
    setEditTime(
      extractLocalTimeInput(
        course.next_delivery_at,
        course.timezone,
        course.daily_send_time
      )
    );
    setEditTimezone(course.timezone);
    setEditDueDay(course.next_due_day ? String(course.next_due_day) : '');
    dueNotifiedForRef.current = null;
    setIsMenuOpen(false);
  }, [
    course.id,
    course.next_delivery_at,
    course.daily_send_time,
    course.timezone,
    course.next_due_day,
  ]);

  useEffect(() => {
    if (!course.next_delivery_at || course.status === 'completed') {
      return;
    }
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [course.next_delivery_at, course.status]);

  useEffect(() => {
    if (!isMenuOpen) return;
    function onDocClick(e: MouseEvent) {
      if (menuWrapRef.current && !menuWrapRef.current.contains(e.target as Node)) {
        setIsMenuOpen(false);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setIsMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKey);
    };
  }, [isMenuOpen]);

  const countdown = formatCountdown(course.next_delivery_at, nowMs);
  const minuteBucket = Math.floor(nowMs / 60000);
  const accessibleMinuteLabel = useMemo(
    () => formatAccessibleMinuteCountdown(course.next_delivery_at, minuteBucket),
    [course.next_delivery_at, minuteBucket]
  );

  useEffect(() => {
    if (
      course.status === 'active' &&
      course.next_delivery_at &&
      countdown.isDue &&
      dueNotifiedForRef.current !== course.next_delivery_at
    ) {
      dueNotifiedForRef.current = course.next_delivery_at;
      onCountdownDue?.();
    }
  }, [course.status, course.next_delivery_at, countdown.isDue, onCountdownDue]);

  const isActionPending = pendingAction !== null;
  const isGenerating = course.status === 'generating';
  const canStart =
    course.status === 'draft' ||
    course.status === 'ready' ||
    course.status === 'error';

  const readPct = Math.min(100, Math.max(0, Math.round(course.reading_progress || 0)));
  const totalSecs = Math.max(0, course.total_reading_seconds || 0);

  async function handleApplySchedule(e: React.FormEvent) {
    e.preventDefault();
    const ok = await onOverrideSchedule({
      next_delivery_date: editDate,
      next_delivery_time: editTime,
      daily_send_time: editTime,
      timezone: editTimezone.trim() || course.timezone,
      next_due_day: editDueDay ? Number(editDueDay) : null,
    });
    if (ok) {
      setIsEditingSchedule(false);
    }
  }

  function handleConfirmDelete() {
    setIsDeleteDialogOpen(false);
    onDeleteCourse();
  }

  function renderPrimaryAction(fullWidthMobile = false) {
    if (canStart) {
      return (
        <button
          type="button"
          className={`btn btn-primary ${fullWidthMobile ? '' : 'btn-primary--desktop'}`}
          disabled={isActionPending || isGenerating}
          aria-busy={pendingAction === 'start'}
          aria-label={lessonCount > 0 ? 'Start course schedule' : 'Generate and start course'}
          title={lessonCount > 0 ? 'Start schedule' : 'Generate lessons & start'}
          onClick={() => onStart(sendFirstNow, false)}
        >
          {pendingAction === 'start' ? (
            <Loader2 size={15} className="spin" aria-hidden="true" />
          ) : (
            <Play size={15} aria-hidden="true" />
          )}
          <span>{lessonCount > 0 ? 'Start' : 'Generate'}</span>
        </button>
      );
    }

    const canSendDueDay =
      (course.status === 'active' || course.status === 'paused') &&
      course.next_due_day !== null;
    const primaryLabel =
      pendingAction === 'send-day'
        ? '...'
        : course.status === 'completed'
          ? 'Done'
          : course.status === 'generating'
            ? '...'
            : course.next_due_day !== null
              ? `D${course.next_due_day}`
              : '—';

    return (
      <button
        type="button"
        className={`btn btn-primary ${fullWidthMobile ? '' : 'btn-primary--desktop'}`}
        disabled={isActionPending || !canSendDueDay}
        aria-busy={pendingAction === 'send-day'}
        aria-label={
          canSendDueDay
            ? `Send Day ${course.next_due_day} now`
            : 'No due lesson to send'
        }
        title={
          canSendDueDay
            ? `Send Day ${course.next_due_day} now`
            : 'No pending day'
        }
        onClick={() => {
          if (course.next_due_day !== null) {
            onSendDueDayNow(course.next_due_day);
          }
        }}
      >
        {pendingAction === 'send-day' || isGenerating ? (
          <Loader2 size={15} className="spin" aria-hidden="true" />
        ) : (
          <Send size={15} aria-hidden="true" />
        )}
        <span className="tabular">{primaryLabel}</span>
      </button>
    );
  }

  return (
    <>
      <section className="card course-header-card" aria-label="Course header">
        <div className="course-header-top">
          <div className="course-header-identity">
            <div className="course-header-title-row">
              <h2 className="course-title">{course.name}</h2>
              <CourseStatusBadge status={course.status} />
            </div>

            <div className="course-meta-list">
              <span className="course-meta-item" title="Pages">
                <FileText size={14} aria-hidden="true" />
                <span>
                  p.{course.start_page}-{course.end_page}/{course.total_pages}
                </span>
              </span>

              <span className="course-meta-item" title="Study days">
                <Calendar size={14} aria-hidden="true" />
                <span>{course.total_days}d</span>
              </span>

              <span className="course-meta-item" title="Delivered">
                <Send size={14} aria-hidden="true" />
                <span>
                  {deliveredCount}/{lessonCount || course.total_days}
                </span>
              </span>

              <span className="course-meta-item" title="Daily schedule">
                <Clock size={14} aria-hidden="true" />
                <span>
                  <span className="mono">{course.daily_send_time}</span> {course.timezone}
                </span>
              </span>

              <span className="course-meta-item" title="Reading progress">
                <BookOpenCheck size={14} aria-hidden="true" />
                <span>{readPct}%</span>
              </span>

              {totalSecs > 0 && (
                <span className="course-meta-item" title="Reading time">
                  <Timer size={14} aria-hidden="true" />
                  <span className="mono">{formatHoursMinutes(totalSecs)}</span>
                </span>
              )}
            </div>
          </div>

          <div className="course-header-actions">
            {canStart && (
              <label
                className="checkbox-inline checkbox-inline--desktop"
                title="Send Day 1 immediately after start"
              >
                <input
                  type="checkbox"
                  checked={sendFirstNow}
                  disabled={isActionPending || isGenerating}
                  onChange={(e) => setSendFirstNow(e.target.checked)}
                />
                <span>D1</span>
              </label>
            )}

            {renderPrimaryAction(false)}

            {canStart && lessonCount > 0 && (
              <button
                type="button"
                className="btn btn-secondary btn-icon btn-secondary--desktop"
                disabled={isActionPending || isGenerating}
                aria-busy={pendingAction === 'rebuild'}
                onClick={() => onStart(sendFirstNow, true)}
                aria-label="Rebuild lessons"
                title="Rebuild lessons"
              >
                <RefreshCw
                  size={15}
                  className={pendingAction === 'rebuild' ? 'spin' : undefined}
                  aria-hidden="true"
                />
              </button>
            )}

            {course.status === 'active' && (
              <button
                type="button"
                className="btn btn-secondary btn-icon btn-secondary--desktop"
                disabled={isActionPending}
                aria-busy={pendingAction === 'pause'}
                onClick={onPause}
                aria-label="Pause delivery"
                title="Pause"
              >
                {pendingAction === 'pause' ? (
                  <Loader2 size={15} className="spin" aria-hidden="true" />
                ) : (
                  <Pause size={15} aria-hidden="true" />
                )}
              </button>
            )}

            {course.status === 'paused' && (
              <button
                type="button"
                className="btn btn-secondary btn-icon btn-secondary--desktop"
                disabled={isActionPending}
                aria-busy={pendingAction === 'resume'}
                onClick={onResume}
                aria-label="Resume delivery"
                title="Resume"
              >
                {pendingAction === 'resume' ? (
                  <Loader2 size={15} className="spin" aria-hidden="true" />
                ) : (
                  <Play size={15} aria-hidden="true" />
                )}
              </button>
            )}

            {course.status !== 'completed' && (
              <button
                type="button"
                className="btn btn-secondary btn-icon btn-secondary--desktop"
                disabled={isActionPending || isGenerating}
                onClick={() => setIsEditingSchedule((v) => !v)}
                aria-expanded={isEditingSchedule}
                aria-label={isEditingSchedule ? 'Close schedule override' : 'Override schedule'}
                title={isEditingSchedule ? 'Close' : 'Schedule override'}
              >
                <CalendarClock size={15} aria-hidden="true" />
              </button>
            )}

            <div className="overflow-menu-wrap" ref={menuWrapRef}>
              <button
                type="button"
                className="btn btn-secondary btn-icon"
                aria-haspopup="menu"
                aria-expanded={isMenuOpen}
                aria-label="More actions"
                title="More actions"
                onClick={() => setIsMenuOpen((v) => !v)}
              >
                <MoreHorizontal size={17} aria-hidden="true" />
              </button>

              {isMenuOpen && (
                <div className="overflow-menu" role="menu" aria-label="Course actions">
                  {canStart && (
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={sendFirstNow}
                      className="overflow-menu-item overflow-menu-mobile-only"
                      disabled={isActionPending || isGenerating}
                      onClick={() => {
                        setSendFirstNow((v) => !v);
                        setIsMenuOpen(false);
                      }}
                    >
                      <Send size={15} aria-hidden="true" />
                      <span>{sendFirstNow ? '✓ Send D1 now' : 'Send D1 now'}</span>
                    </button>
                  )}

                  {canStart && lessonCount > 0 && (
                    <button
                      type="button"
                      role="menuitem"
                      className="overflow-menu-item overflow-menu-mobile-only"
                      disabled={isActionPending || isGenerating}
                      onClick={() => {
                        setIsMenuOpen(false);
                        onStart(sendFirstNow, true);
                      }}
                    >
                      <RefreshCw size={15} aria-hidden="true" />
                      <span>Rebuild</span>
                    </button>
                  )}

                  {course.status === 'active' && (
                    <button
                      type="button"
                      role="menuitem"
                      className="overflow-menu-item overflow-menu-mobile-only"
                      disabled={isActionPending}
                      onClick={() => {
                        setIsMenuOpen(false);
                        onPause();
                      }}
                    >
                      <Pause size={15} aria-hidden="true" />
                      <span>Pause</span>
                    </button>
                  )}

                  {course.status === 'paused' && (
                    <button
                      type="button"
                      role="menuitem"
                      className="overflow-menu-item overflow-menu-mobile-only"
                      disabled={isActionPending}
                      onClick={() => {
                        setIsMenuOpen(false);
                        onResume();
                      }}
                    >
                      <Play size={15} aria-hidden="true" />
                      <span>Resume</span>
                    </button>
                  )}

                  {course.status !== 'completed' && (
                    <button
                      type="button"
                      role="menuitem"
                      className="overflow-menu-item overflow-menu-mobile-only"
                      disabled={isActionPending || isGenerating}
                      onClick={() => {
                        setIsMenuOpen(false);
                        setIsEditingSchedule((v) => !v);
                      }}
                    >
                      <CalendarClock size={15} aria-hidden="true" />
                      <span>Schedule</span>
                    </button>
                  )}

                  <div className="overflow-menu-divider overflow-menu-mobile-only" />

                  <button
                    type="button"
                    role="menuitem"
                    className="overflow-menu-item overflow-menu-item--danger"
                    disabled={isActionPending || isGenerating}
                    onClick={() => {
                      setIsMenuOpen(false);
                      setIsDeleteDialogOpen(true);
                    }}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                    <span>Delete</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Next Delivery Strip */}
        {course.status !== 'completed' && (course.next_delivery_at || course.next_due_day !== null) && (
          <div className="next-strip">
            <div className="next-strip-left">
              <span className="next-strip-label">
                <Clock size={15} aria-hidden="true" />
                <span>
                  {course.next_due_day !== null ? `Day ${course.next_due_day}` : 'Next'}
                  {course.next_delivery_at
                    ? ` · ${formatNextStripDate(course.next_delivery_at, course.timezone)}`
                    : ''}
                </span>
              </span>

              {course.next_delivery_at && (
                <>
                  <span
                    className={`countdown-pill ${countdown.isDue ? 'countdown-pill--due' : ''}`}
                    aria-hidden="true"
                  >
                    {course.status === 'paused' ? `Paused · ${countdown.label}` : countdown.label}
                  </span>
                  <span className="sr-only" aria-live="polite">
                    {course.status === 'paused'
                      ? `Course paused. ${accessibleMinuteLabel}`
                      : accessibleMinuteLabel}
                  </span>
                </>
              )}
            </div>

            {!isEditingSchedule && (
              <button
                type="button"
                className="btn btn-secondary btn-xs btn-icon"
                disabled={isActionPending || isGenerating}
                onClick={() => setIsEditingSchedule(true)}
                aria-label="Override delivery time"
                title="Override time"
              >
                <CalendarClock size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {isEditingSchedule && (
          <form className="schedule-override-box" onSubmit={handleApplySchedule}>
            <div className="field">
              <label htmlFor="ovr-date" className="field-label">
                Date
              </label>
              <input
                id="ovr-date"
                type="date"
                className="field-input field-input--mono"
                value={editDate}
                disabled={isActionPending}
                required
                onChange={(e) => setEditDate(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="ovr-time" className="field-label">
                Time
              </label>
              <input
                id="ovr-time"
                type="time"
                className="field-input field-input--mono"
                value={editTime}
                disabled={isActionPending}
                required
                onChange={(e) => setEditTime(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="ovr-tz" className="field-label">
                Timezone
              </label>
              <input
                id="ovr-tz"
                type="text"
                className="field-input"
                value={editTimezone}
                disabled={isActionPending}
                required
                onChange={(e) => setEditTimezone(e.target.value)}
              />
            </div>

            <div className="field">
              <label htmlFor="ovr-day" className="field-label">
                Day
              </label>
              <input
                id="ovr-day"
                type="number"
                min={1}
                max={course.total_days}
                className="field-input tabular"
                value={editDueDay}
                placeholder="Auto"
                disabled={isActionPending}
                onChange={(e) => setEditDueDay(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
              <button
                type="submit"
                className="btn btn-primary btn-sm btn-icon"
                disabled={isActionPending}
                aria-busy={pendingAction === 'schedule'}
                aria-label="Apply schedule"
                title="Apply"
              >
                {pendingAction === 'schedule' ? (
                  <Loader2 size={14} className="spin" aria-hidden="true" />
                ) : (
                  <Check size={14} aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm btn-icon"
                disabled={isActionPending}
                onClick={() => setIsEditingSchedule(false)}
                aria-label="Cancel schedule override"
                title="Cancel"
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          </form>
        )}

        {isGenerating && (
          <div className="alert alert--info" role="status" aria-live="polite">
            <div className="alert-content">
              <Loader2 size={15} className="spin" aria-hidden="true" />
              <span>{course.generation_progress || 'Generating...'}</span>
            </div>
          </div>
        )}

        {course.source_type === 'pdf' && course.extraction_status === 'running' && (
          <div className="alert alert--info" role="status" aria-live="polite">
            <Loader2 size={15} className="spin" aria-hidden="true" />
            <span>PDF extraction: {course.extraction_progress || 'queued'}</span>
          </div>
        )}

        {course.source_type === 'pdf' &&
          course.extraction_status === 'done' &&
          course.extraction_progress.includes('failed pages:') && (
            <div className="alert alert--warning" role="status">
              <span>Some pages could not be extracted. {course.extraction_progress}</span>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={isActionPending}
                onClick={onRetryFailedExtraction}
              >
                {pendingAction === 'retry-extraction' ? (
                  <Loader2 size={14} className="spin" aria-hidden="true" />
                ) : null}
                Retry failed pages
              </button>
            </div>
          )}

        {course.last_error && (
          <div className="alert alert--error" role="alert">
            <span>{course.last_error}</span>
          </div>
        )}
      </section>

      {/* Sticky mobile primary action bar (<640px) */}
      <div className="mobile-sticky-cta" aria-label="Primary action">
        {renderPrimaryAction(true)}
      </div>

      {/* Confirm Delete Dialog */}
      <ConfirmDialog
        isOpen={isDeleteDialogOpen}
        titleId="delete-course-dialog-title"
        descId="delete-course-dialog-desc"
        title="Delete course?"
        description={
          <p style={{ margin: 0 }}>
            Remove <strong style={{ color: 'var(--text)' }}>{course.name}</strong> and its lessons?
          </p>
        }
        isBusy={pendingAction === 'delete'}
        onCancel={() => setIsDeleteDialogOpen(false)}
        onConfirm={handleConfirmDelete}
      />
    </>
  );
}
