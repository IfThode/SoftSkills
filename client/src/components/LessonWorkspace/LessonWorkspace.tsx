import { useState } from 'react';
import {
  CheckCircle2,
  Eye,
  ListChecks,
  Loader2,
  RefreshCw,
  Repeat,
  Send,
  Trash2,
} from 'lucide-react';
import type {
  BusyLessonAction,
  PendingCourseAction,
} from '../../hooks/useCourseWorkspace';
import type { DeliveryLog, Lesson } from '../../types/course';
import {
  formatHoursMinutes,
  formatSubMinuteHint,
} from '../../utils/readingTime';
import { formatEthiopianDateTime } from '../../utils/schedule';
import { ConfirmDialog } from '../ConfirmDialog/ConfirmDialog';
import { LessonStatusBadge } from '../StatusBadge/StatusBadge';

interface LessonWorkspaceProps {
  lessons: Lesson[];
  deliveryLogs: DeliveryLog[];
  busyLesson: BusyLessonAction | null;
  pendingAction?: PendingCourseAction;
  isCourseGenerating: boolean;
  onPreview: (lesson: Lesson) => void;
  onRegenerate: (lesson: Lesson) => void;
  onSendNow: (lesson: Lesson) => void;
  onResend: (lesson: Lesson) => void;
  onDeleteLesson: (lesson: Lesson) => Promise<boolean>;
  onDeleteAllLessons?: () => Promise<boolean>;
}

export function LessonWorkspace({
  lessons,
  deliveryLogs,
  busyLesson,
  pendingAction = null,
  isCourseGenerating,
  onPreview,
  onRegenerate,
  onSendNow,
  onResend,
  onDeleteLesson,
  onDeleteAllLessons,
}: LessonWorkspaceProps) {
  const [confirmTarget, setConfirmTarget] = useState<
    | { kind: 'single'; lesson: Lesson }
    | { kind: 'all' }
    | null
  >(null);

  if (lessons.length === 0) {
    return (
      <section className="panel" aria-label="Lessons">
        <div className="empty-state">
          <div className="empty-state-icon" aria-hidden="true">
            <ListChecks size={20} />
          </div>
          <h3 className="empty-state-title">No lessons yet</h3>
        </div>
      </section>
    );
  }

  const sentCounts = new Map<string, number>();
  for (const log of deliveryLogs) {
    if (log.lesson_id && log.status === 'delivered') {
      sentCounts.set(log.lesson_id, (sentCounts.get(log.lesson_id) || 0) + 1);
    }
  }

  const isDeletingAll = pendingAction === 'delete-lessons';

  async function handleConfirmDelete() {
    if (!confirmTarget) return;
    if (confirmTarget.kind === 'single') {
      await onDeleteLesson(confirmTarget.lesson);
    } else if (onDeleteAllLessons) {
      await onDeleteAllLessons();
    }
    setConfirmTarget(null);
  }

  return (
    <section className="panel" aria-labelledby="lessons-table-heading">
      <div className="panel-header">
        <h2 id="lessons-table-heading" className="panel-title">
          Lessons ({lessons.length})
        </h2>

        {onDeleteAllLessons && (
          <button
            type="button"
            className="btn btn-secondary btn-sm btn-icon"
            disabled={
              busyLesson !== null || isDeletingAll || isCourseGenerating
            }
            aria-busy={isDeletingAll}
            onClick={() => setConfirmTarget({ kind: 'all' })}
            aria-label="Delete all lessons"
            title="Delete all lessons"
          >
            {isDeletingAll ? (
              <Loader2 size={14} className="spin" aria-hidden="true" />
            ) : (
              <Trash2 size={14} aria-hidden="true" />
            )}
          </button>
        )}
      </div>

      <div className="table-wrap">
        <table className="data-table data-table--compact">
          <thead>
            <tr>
              <th scope="col" style={{ width: '56px' }}>Day</th>
              <th scope="col">Lesson</th>
              <th scope="col" style={{ width: '150px' }}>Topic</th>
              <th scope="col" style={{ width: '132px' }}>Reading</th>
              <th scope="col" style={{ width: '124px' }}>Status</th>
              <th scope="col" style={{ width: '156px', textAlign: 'right' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {lessons.map((lesson) => {
              const isRowBusy = busyLesson?.lessonId === lesson.id;
              const isRegenerating =
                lesson.status === 'generating' ||
                (isRowBusy && busyLesson?.action === 'regenerate');
              const isSending =
                lesson.status === 'sending' ||
                (isRowBusy &&
                  (busyLesson?.action === 'send' || busyLesson?.action === 'resend'));
              const isDeletingRow = isRowBusy && busyLesson?.action === 'delete';
              const anyBusy = busyLesson !== null || isDeletingAll;
              const hasContent = Boolean(
                lesson.has_content || lesson.markdown_content
              );
              const canPreview = hasContent;
              const canSendFirst =
                !anyBusy &&
                !isCourseGenerating &&
                hasContent &&
                (lesson.status === 'ready' || lesson.status === 'failed');
              const canResend =
                !anyBusy &&
                !isCourseGenerating &&
                hasContent &&
                lesson.status === 'delivered';

              const pagesText =
                lesson.source_pages.length > 0
                  ? `p.${lesson.source_pages[0]}${
                      lesson.source_pages.length > 1
                        ? `-${lesson.source_pages[lesson.source_pages.length - 1]}`
                        : ''
                    }`
                  : '';

              const sentCount =
                sentCounts.get(lesson.id) || (lesson.status === 'delivered' ? 1 : 0);
              const attemptCount = lesson.attempts || 0;

              return (
                <tr key={lesson.id}>
                  <td className="tabular" style={{ fontWeight: 600 }}>
                    D{lesson.study_day}
                  </td>

                  <td style={{ maxWidth: '340px' }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' }}>
                      <span
                        className="mono"
                        style={{
                          fontSize: '12px',
                          color: 'var(--accent-ink)',
                          fontWeight: 600,
                        }}
                      >
                        {lesson.filename}
                      </span>
                      {canPreview ? (
                        <button
                          type="button"
                          className="lesson-link-btn"
                          onClick={() => onPreview(lesson)}
                          title={lesson.title}
                        >
                          <span className="lesson-title-text">
                            {lesson.title}
                          </span>
                        </button>
                      ) : (
                        <span style={{ fontWeight: 500 }}>{lesson.title}</span>
                      )}
                      {pagesText && (
                        <span
                          className="tabular"
                          style={{ fontSize: '12px', color: 'var(--text-2)' }}
                        >
                          {pagesText}
                        </span>
                      )}
                    </div>
                    {lesson.last_error && (
                      <div className="field-error" role="alert">
                        {lesson.last_error}
                      </div>
                    )}
                  </td>

                  <td style={{ fontSize: '13px', color: 'var(--text-2)' }}>
                    <span style={{ color: 'var(--text)' }}>{lesson.course_topic_name}</span>
                    {lesson.message_thread_id ? (
                      <span className="mono" style={{ fontSize: '12px', marginLeft: '6px' }}>
                        #{lesson.message_thread_id}
                      </span>
                    ) : null}
                  </td>

                  <td>
                    {(() => {
                      const prog = Math.min(100, Math.max(0, lesson.read_progress || 0));
                      const secs = Math.max(0, lesson.reading_seconds || 0);
                      const subHint = formatSubMinuteHint(secs);
                      return (
                        <div className="lesson-reading-cell">
                          <div className="lesson-reading-row">
                            {secs > 0 ? (
                              <>
                                <span className="mono" style={{ fontSize: '13px', fontWeight: 600 }}>
                                  {formatHoursMinutes(secs)}
                                </span>
                                {subHint ? (
                                  <span style={{ fontSize: '12px', color: 'var(--text-2)' }}>
                                    ({subHint})
                                  </span>
                                ) : null}
                              </>
                            ) : (
                              <span style={{ fontSize: '13px', color: 'var(--text-3)' }}>
                                —
                              </span>
                            )}
                          </div>
                          <div className="lesson-reading-row">
                            <div className="progress-track" style={{ flex: 1 }}>
                              <div
                                className={`progress-fill ${
                                  prog >= 100 ? 'progress-fill--complete' : ''
                                }`}
                                style={{ width: `${prog}%` }}
                              />
                            </div>
                            <span
                              className="tabular"
                              style={{
                                fontSize: '12px',
                                fontWeight: 600,
                                color: prog >= 100 ? 'var(--success-ink)' : 'var(--text-2)',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '2px',
                                minWidth: '34px',
                                justifyContent: 'flex-end',
                              }}
                            >
                              {prog >= 100 && <CheckCircle2 size={11} aria-hidden="true" />}
                              <span>{prog}%</span>
                            </span>
                          </div>
                        </div>
                      );
                    })()}
                  </td>

                  <td
                    title={
                      lesson.delivered_at
                        ? formatEthiopianDateTime(lesson.delivered_at)
                        : undefined
                    }
                  >
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                      <LessonStatusBadge
                        status={lesson.status}
                        deliveryMode={lesson.delivery_mode}
                      />
                      {sentCount > 1 && (
                        <span
                          className="tabular"
                          style={{ fontSize: '12px', color: 'var(--text-2)', fontWeight: 600 }}
                          title={`Sent ${sentCount} times`}
                        >
                          {sentCount}x
                        </span>
                      )}
                      {attemptCount > 0 && (
                        <span
                          className="tabular"
                          style={{ fontSize: '11px', color: 'var(--text-2)' }}
                          title={`${attemptCount} delivery attempt(s) recorded`}
                        >
                          {attemptCount} attempt{attemptCount === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                  </td>

                  <td>
                    <div style={{ display: 'flex', gap: '6px', justifyContent: 'flex-end', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs btn-icon"
                        disabled={!canPreview}
                        onClick={() => onPreview(lesson)}
                        title={`Preview ${lesson.filename}`}
                        aria-label={`Preview ${lesson.filename}`}
                      >
                        <Eye size={14} aria-hidden="true" />
                      </button>

                      <button
                        type="button"
                        className="btn btn-secondary btn-xs btn-icon"
                        disabled={anyBusy || isCourseGenerating || lesson.status === 'sending'}
                        aria-busy={isRegenerating}
                        onClick={() => onRegenerate(lesson)}
                        title={`Regenerate ${lesson.filename}`}
                        aria-label={`Regenerate ${lesson.filename}`}
                      >
                        {isRegenerating ? (
                          <Loader2 size={14} className="spin" aria-hidden="true" />
                        ) : (
                          <RefreshCw size={14} aria-hidden="true" />
                        )}
                      </button>

                      {lesson.status === 'delivered' ||
                      (isRowBusy && busyLesson?.action === 'resend') ? (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs btn-icon"
                          disabled={!canResend || isSending}
                          aria-busy={isSending}
                          onClick={() => onResend(lesson)}
                          title={`Resend ${lesson.filename}`}
                          aria-label={`Resend ${lesson.filename}`}
                        >
                          {isSending ? (
                            <Loader2 size={14} className="spin" aria-hidden="true" />
                          ) : (
                            <Repeat size={14} aria-hidden="true" />
                          )}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs btn-icon"
                          disabled={!canSendFirst}
                          aria-busy={isSending}
                          onClick={() => onSendNow(lesson)}
                          title={lesson.status === 'failed' ? `Retry ${lesson.filename}` : `Send ${lesson.filename}`}
                          aria-label={lesson.status === 'failed' ? `Retry ${lesson.filename}` : `Send ${lesson.filename}`}
                        >
                          {isSending ? (
                            <Loader2 size={14} className="spin" aria-hidden="true" />
                          ) : (
                            <Send size={14} aria-hidden="true" />
                          )}
                        </button>
                      )}

                      <button
                        type="button"
                        className="btn btn-secondary btn-xs btn-icon"
                        disabled={
                          anyBusy ||
                          isCourseGenerating ||
                          lesson.status === 'generating' ||
                          lesson.status === 'sending'
                        }
                        aria-busy={isDeletingRow}
                        onClick={() => setConfirmTarget({ kind: 'single', lesson })}
                        title={`Delete ${lesson.filename}`}
                        aria-label={`Delete ${lesson.filename}`}
                      >
                        {isDeletingRow ? (
                          <Loader2 size={14} className="spin" aria-hidden="true" />
                        ) : (
                          <Trash2 size={14} aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <ConfirmDialog
        isOpen={Boolean(confirmTarget)}
        titleId="delete-lesson-dialog-title"
        descId="delete-lesson-dialog-desc"
        title={
          confirmTarget?.kind === 'all'
            ? 'Delete all lessons?'
            : 'Delete lesson?'
        }
        description={
          confirmTarget?.kind === 'all' ? (
            <p style={{ margin: 0 }}>
              Delete all <strong style={{ color: 'var(--text)' }}>{lessons.length}</strong>{' '}
              lessons in this course?
            </p>
          ) : confirmTarget?.kind === 'single' ? (
            <p style={{ margin: 0 }}>
              Delete{' '}
              <strong style={{ color: 'var(--text)' }}>
                D{confirmTarget.lesson.study_day} · {confirmTarget.lesson.title}
              </strong>{' '}
              (<span className="mono">{confirmTarget.lesson.filename}</span>)?
            </p>
          ) : null
        }
        isBusy={
          confirmTarget?.kind === 'all'
            ? isDeletingAll
            : busyLesson?.action === 'delete'
        }
        onCancel={() => setConfirmTarget(null)}
        onConfirm={() => void handleConfirmDelete()}
      />
    </section>
  );
}
