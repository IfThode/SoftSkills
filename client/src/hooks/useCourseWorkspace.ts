import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api/client';
import type { Course, DeliveryLog, Lesson } from '../types/course';
import {
  cacheCourseDetailSnapshot,
  cacheCoursesList,
  cacheLessonMarkdownText,
  clearCachedCourseDetailSnapshot,
  loadCachedCourseDetailSnapshot,
  loadCachedCoursesList,
  readOfflineReadingQueue,
  removeCachedLessonMarkdownText,
  removeOfflineLessonEntries,
  setOfflineLessonQueueEntry,
  setOfflinePdfQueueEntry,
} from '../utils/offlineReadingQueue';
import { computeCourseReadingStats } from '../utils/readingTime';

export interface BannerNotice {
  kind: 'success' | 'error' | 'info';
  message: string;
}

export type PendingCourseAction =
  | 'start'
  | 'rebuild'
  | 'pause'
  | 'resume'
  | 'schedule'
  | 'send-day'
  | 'retry-extraction'
  | 'delete'
  | 'delete-lessons'
  | 'clear-reading'
  | 'clear-history'
  | null;

export interface BusyLessonAction {
  lessonId: string;
  action: 'regenerate' | 'send' | 'resend' | 'delete' | 'clear-reading';
}

export function useCourseWorkspace(enabled: boolean = true) {
  const [courses, setCourses] = useState<Course[]>([]);
  const [selectedCourseId, setSelectedCourseId] = useState<string | null>(null);
  const [selectedCourse, setSelectedCourse] = useState<Course | null>(null);
  const [lessons, setLessons] = useState<Lesson[]>([]);
  const [deliveryLogs, setDeliveryLogs] = useState<DeliveryLog[]>([]);

  const [isLoadingCourses, setIsLoadingCourses] = useState(true);
  const [busyLesson, setBusyLesson] = useState<BusyLessonAction | null>(null);
  const [busyLogId, setBusyLogId] = useState<number | null>(null);
  const [pendingAction, setPendingAction] = useState<PendingCourseAction>(null);
  const [banner, setBanner] = useState<BannerNotice | null>(null);

  const courseActionLockRef = useRef(false);
  const lessonLockRef = useRef(false);
  const logLockRef = useRef(false);
  const bannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unsyncedSecondsRef = useRef<Map<string, number>>(new Map());
  const pendingProgressRef = useRef<
    Map<string, { value: number; allowDecrease?: boolean }>
  >(new Map());
  const inFlightFlushRef = useRef<Set<string>>(new Set());
  const pendingReflushRef = useRef<Set<string>>(new Set());
  const lessonResetEpochRef = useRef<Map<string, number>>(new Map());
  const unsyncedPdfSecondsRef = useRef<Map<string, number>>(new Map());
  const inFlightPdfFlushRef = useRef<Set<string>>(new Set());
  const pendingPdfReflushRef = useRef<Set<string>>(new Set());
  const coursePdfResetEpochRef = useRef<Map<string, number>>(new Map());

  const mergePendingIntoLesson = useCallback((lesson: Lesson): Lesson => {
    const extraSeconds = unsyncedSecondsRef.current.get(lesson.id) || 0;
    const pendingProg = pendingProgressRef.current.get(lesson.id);
    if (extraSeconds === 0 && !pendingProg) return lesson;

    const mergedProgress = pendingProg
      ? pendingProg.allowDecrease
        ? pendingProg.value
        : Math.max(lesson.read_progress || 0, pendingProg.value)
      : lesson.read_progress || 0;

    return {
      ...lesson,
      reading_seconds: Math.max(0, (lesson.reading_seconds || 0) + extraSeconds),
      read_progress: Math.min(100, Math.max(0, mergedProgress)),
      last_read_at:
        extraSeconds > 0 || (pendingProg && pendingProg.value > 0)
          ? lesson.last_read_at || new Date().toISOString()
          : lesson.last_read_at,
    };
  }, []);

  const mergePendingIntoLessons = useCallback(
    (items: Lesson[]): Lesson[] => items.map(mergePendingIntoLesson),
    [mergePendingIntoLesson]
  );

  const applyReadingSummaryToCourse = useCallback(
    (course: Course, mergedLessons: Lesson[]): Course => {
      const extraPdfSeconds = unsyncedPdfSecondsRef.current.get(course.id) || 0;
      const courseWithPdf =
        extraPdfSeconds > 0
          ? {
              ...course,
              pdf_reading_seconds: Math.max(
                0,
                (course.pdf_reading_seconds || 0) + extraPdfSeconds
              ),
              pdf_last_read_at:
                course.pdf_last_read_at || new Date().toISOString(),
            }
          : course;
      const summary = computeCourseReadingStats(mergedLessons, courseWithPdf);
      return {
        ...courseWithPdf,
        reading_progress: summary.progressPercent,
        total_reading_seconds: summary.totalReadingSeconds,
        lessons_count: summary.lessonsCount,
        lessons_read_count: summary.lessonsReadCount,
      };
    },
    []
  );

  const clearBanner = useCallback(() => {
    if (bannerTimerRef.current) {
      clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
    setBanner(null);
  }, []);

  const notify = useCallback(
    (kind: BannerNotice['kind'], message: string) => {
      if (bannerTimerRef.current) {
        clearTimeout(bannerTimerRef.current);
        bannerTimerRef.current = null;
      }
      setBanner({ kind, message });
      if (kind !== 'error') {
        bannerTimerRef.current = setTimeout(() => {
          setBanner(null);
          bannerTimerRef.current = null;
        }, 4000);
      }
    },
    []
  );

  const refreshCourseDetail = useCallback(
    async (courseId: string) => {
      let detail: {
        course: Course;
        lessons: Lesson[];
        deliveryLogs: DeliveryLog[];
      };

      try {
        detail = await api.getCourseDetail(courseId);
        cacheCourseDetailSnapshot(courseId, detail);
        for (const item of detail.lessons) {
          if (item.markdown_content) {
            cacheLessonMarkdownText(item.id, item.markdown_content);
          }
        }
      } catch (err) {
        const isOffline =
          (err instanceof ApiError && (err.status === 0 || err.status === 503)) ||
          (typeof navigator !== 'undefined' && navigator.onLine === false);
        const cached = isOffline ? loadCachedCourseDetailSnapshot(courseId) : null;
        if (!cached) throw err;
        detail = cached;
      }

      const mergedLessons = mergePendingIntoLessons(detail.lessons);
      const mergedCourse = applyReadingSummaryToCourse(
        detail.course,
        mergedLessons
      );
      setSelectedCourse(mergedCourse);
      setLessons(mergedLessons);
      setDeliveryLogs(detail.deliveryLogs);
      setCourses((prev) =>
        prev.map((c) => (c.id === mergedCourse.id ? mergedCourse : c))
      );
    },
    [applyReadingSummaryToCourse, mergePendingIntoLessons]
  );

  const hydrateOfflineQueueToRefs = useCallback(() => {
    const queue = readOfflineReadingQueue();
    for (const [lessonId, entry] of Object.entries(queue.lessons)) {
      if (entry.deltaSeconds > 0 && !unsyncedSecondsRef.current.has(lessonId)) {
        unsyncedSecondsRef.current.set(lessonId, entry.deltaSeconds);
      }
      if (
        entry.readProgress !== undefined &&
        !pendingProgressRef.current.has(lessonId)
      ) {
        pendingProgressRef.current.set(lessonId, {
          value: entry.readProgress,
          allowDecrease: entry.allowDecrease,
        });
      }
    }
    for (const [courseId, entry] of Object.entries(queue.pdfs)) {
      if (entry.deltaSeconds > 0 && !unsyncedPdfSecondsRef.current.has(courseId)) {
        unsyncedPdfSecondsRef.current.set(courseId, entry.deltaSeconds);
      }
    }
  }, []);

  useEffect(() => {
    if (!enabled) {
      setIsLoadingCourses(false);
      setCourses([]);
      setSelectedCourseId(null);
      setSelectedCourse(null);
      setLessons([]);
      setDeliveryLogs([]);
      return;
    }

    hydrateOfflineQueueToRefs();

    let cancelled = false;
    setIsLoadingCourses(true);
    async function boot() {
      try {
        let fetchedCourses: Course[];
        try {
          const coursesRes = await api.listCourses();
          fetchedCourses = coursesRes.courses;
          cacheCoursesList(fetchedCourses);
        } catch (err) {
          const isOffline =
            (err instanceof ApiError && (err.status === 0 || err.status === 503)) ||
            (typeof navigator !== 'undefined' && navigator.onLine === false);
          const cachedCourses = isOffline ? loadCachedCoursesList() : null;
          if (!cachedCourses) throw err;
          fetchedCourses = cachedCourses;
        }

        if (cancelled) return;
        const hydratedCourses = fetchedCourses.map((c) => {
          const extraPdf = unsyncedPdfSecondsRef.current.get(c.id) || 0;
          return extraPdf > 0
            ? {
                ...c,
                pdf_reading_seconds: Math.max(0, (c.pdf_reading_seconds || 0) + extraPdf),
                total_reading_seconds: Math.max(0, (c.total_reading_seconds || 0) + extraPdf),
              }
            : c;
        });
        setCourses(hydratedCourses);
        if (hydratedCourses.length > 0) {
          const firstId = hydratedCourses[0].id;
          setSelectedCourseId(firstId);
          await refreshCourseDetail(firstId);
        }
      } catch (err) {
        if (!cancelled) {
          notify(
            'error',
            err instanceof Error ? err.message : 'Failed to load courses.'
          );
        }
      } finally {
        if (!cancelled) setIsLoadingCourses(false);
      }
    }
    void boot();
    return () => {
      cancelled = true;
      if (bannerTimerRef.current) clearTimeout(bannerTimerRef.current);
    };
  }, [enabled, hydrateOfflineQueueToRefs, notify, refreshCourseDetail]);

  useEffect(() => {
    if (!selectedCourse) return;
    const extractionRunning = selectedCourse.extraction_status === 'running';
    if (!extractionRunning && (
      selectedCourse.status !== 'generating' &&
      selectedCourse.status !== 'active'
    )) {
      return;
    }

    const intervalMs =
      extractionRunning || selectedCourse.status === 'generating' ? 2500 : 12000;
    const timer = setInterval(() => {
      void refreshCourseDetail(selectedCourse.id).catch(() => {});
    }, intervalMs);

    return () => clearInterval(timer);
  }, [selectedCourse, refreshCourseDetail]);

  const selectCourse = useCallback(
    async (courseId: string) => {
      setSelectedCourseId(courseId);
      clearBanner();
      try {
        await refreshCourseDetail(courseId);
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to load course.'
        );
      }
    },
    [clearBanner, notify, refreshCourseDetail]
  );

  const registerUploadedCourse = useCallback(
    (course: Course) => {
      setCourses((prev) => [course, ...prev]);
      setSelectedCourseId(course.id);
      setSelectedCourse(course);
      setLessons([]);
      setDeliveryLogs([]);
      notify(
        'success',
        `Uploaded "${course.original_filename}" (${course.total_pages} pages).`
      );
    },
    [notify]
  );

  const updateSelectedCourse = useCallback((updated: Course) => {
    setSelectedCourse(updated);
    setCourses((prev) =>
      prev.map((c) => (c.id === updated.id ? updated : c))
    );
  }, []);

  const startCourse = useCallback(
    async (sendFirstDayImmediately: boolean, regenerateAll?: boolean) => {
      if (!selectedCourse || courseActionLockRef.current) return false;
      courseActionLockRef.current = true;
      setPendingAction(regenerateAll ? 'rebuild' : 'start');

      try {
        const res = await api.startCourse(selectedCourse.id, {
          sendFirstDayImmediately,
          regenerateAll,
        });
        updateSelectedCourse(res.course);
        await refreshCourseDetail(selectedCourse.id);
        notify(
          'info',
          res.generating
            ? 'Generating daily lessons...'
            : 'Course schedule started.'
        );
        return true;
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to start course.'
        );
        return false;
      } finally {
        courseActionLockRef.current = false;
        setPendingAction(null);
      }
    },
    [notify, refreshCourseDetail, selectedCourse, updateSelectedCourse]
  );

  const retryFailedPdfPages = useCallback(async () => {
    if (!selectedCourse || courseActionLockRef.current) return;
    courseActionLockRef.current = true;
    setPendingAction('retry-extraction');
    try {
      const result = await api.retryFailedPdfPages(selectedCourse.id);
      notify('info', `Retrying ${result.retriedCount} failed PDF page(s).`);
      await refreshCourseDetail(selectedCourse.id);
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Could not retry failed PDF pages.');
    } finally {
      courseActionLockRef.current = false;
      setPendingAction(null);
    }
  }, [notify, refreshCourseDetail, selectedCourse]);

  const pauseCourse = useCallback(async () => {
    if (!selectedCourse || courseActionLockRef.current) return;
    courseActionLockRef.current = true;
    setPendingAction('pause');
    try {
      const { course } = await api.pauseCourse(selectedCourse.id);
      updateSelectedCourse(course);
      notify('info', 'Course paused.');
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : 'Failed to pause course.'
      );
    } finally {
      courseActionLockRef.current = false;
      setPendingAction(null);
    }
  }, [notify, selectedCourse, updateSelectedCourse]);

  const resumeCourse = useCallback(async () => {
    if (!selectedCourse || courseActionLockRef.current) return;
    courseActionLockRef.current = true;
    setPendingAction('resume');
    try {
      const { course } = await api.resumeCourse(selectedCourse.id);
      updateSelectedCourse(course);
      notify('success', 'Course resumed.');
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : 'Failed to resume course.'
      );
    } finally {
      courseActionLockRef.current = false;
      setPendingAction(null);
    }
  }, [notify, selectedCourse, updateSelectedCourse]);

  const sendDueDayNow = useCallback(
    async (studyDay: number) => {
      if (!selectedCourse || courseActionLockRef.current) return;
      courseActionLockRef.current = true;
      setPendingAction('send-day');
      try {
        const res = await api.sendDayNow(selectedCourse.id, studyDay);
        const mergedLessons = mergePendingIntoLessons(res.lessons);
        updateSelectedCourse(applyReadingSummaryToCourse(res.course, mergedLessons));
        setLessons(mergedLessons);
        setDeliveryLogs(res.deliveryLogs);
        notify('success', `Day ${studyDay} delivered to Telegram.`);
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to deliver day.'
        );
        await refreshCourseDetail(selectedCourse.id).catch(() => {});
      } finally {
        courseActionLockRef.current = false;
        setPendingAction(null);
      }
    },
    [notify, refreshCourseDetail, selectedCourse, updateSelectedCourse]
  );

  const deleteSelectedCourse = useCallback(async () => {
    if (!selectedCourse || courseActionLockRef.current) return;
    courseActionLockRef.current = true;
    setPendingAction('delete');
    const deletedId = selectedCourse.id;
    const lessonIdsToClear = lessons
      .filter((l) => l.course_id === deletedId)
      .map((l) => l.id);
    try {
      await api.deleteCourse(deletedId);
      unsyncedPdfSecondsRef.current.delete(deletedId);
      pendingPdfReflushRef.current.delete(deletedId);
      coursePdfResetEpochRef.current.set(
        deletedId,
        (coursePdfResetEpochRef.current.get(deletedId) || 0) + 1
      );
      setOfflinePdfQueueEntry(deletedId, null);
      clearCachedCourseDetailSnapshot(deletedId);
      for (const lid of lessonIdsToClear) {
        unsyncedSecondsRef.current.delete(lid);
        pendingProgressRef.current.delete(lid);
        pendingReflushRef.current.delete(lid);
        lessonResetEpochRef.current.set(
          lid,
          (lessonResetEpochRef.current.get(lid) || 0) + 1
        );
        removeCachedLessonMarkdownText(lid);
      }
      removeOfflineLessonEntries(lessonIdsToClear);

      const remaining = courses.filter((c) => c.id !== deletedId);
      setCourses(remaining);
      if (remaining.length > 0) {
        setSelectedCourseId(remaining[0].id);
        await refreshCourseDetail(remaining[0].id);
      } else {
        setSelectedCourseId(null);
        setSelectedCourse(null);
        setLessons([]);
        setDeliveryLogs([]);
      }
      notify('info', 'Course deleted.');
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : 'Failed to delete course.'
      );
    } finally {
      courseActionLockRef.current = false;
      setPendingAction(null);
    }
  }, [courses, lessons, notify, refreshCourseDetail, selectedCourse]);

  const deleteLesson = useCallback(
    async (lesson: Lesson): Promise<boolean> => {
      if (lessonLockRef.current || courseActionLockRef.current) return false;
      lessonLockRef.current = true;
      setBusyLesson({ lessonId: lesson.id, action: 'delete' });
      try {
        const res = await api.deleteLesson(lesson.id);
        unsyncedSecondsRef.current.delete(lesson.id);
        pendingProgressRef.current.delete(lesson.id);
        pendingReflushRef.current.delete(lesson.id);
        lessonResetEpochRef.current.set(
          lesson.id,
          (lessonResetEpochRef.current.get(lesson.id) || 0) + 1
        );
        removeOfflineLessonEntries([lesson.id]);
        removeCachedLessonMarkdownText(lesson.id);

        const mergedLessons = mergePendingIntoLessons(res.lessons);
        setLessons(mergedLessons);
        if (res.course) {
          updateSelectedCourse(
            applyReadingSummaryToCourse(res.course, mergedLessons)
          );
        }
        notify('info', `Deleted ${lesson.filename}.`);
        return true;
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to delete lesson.'
        );
        return false;
      } finally {
        lessonLockRef.current = false;
        setBusyLesson(null);
      }
    },
    [applyReadingSummaryToCourse, mergePendingIntoLessons, notify, updateSelectedCourse]
  );

  const deleteAllCourseLessons = useCallback(async (): Promise<boolean> => {
    if (!selectedCourse || courseActionLockRef.current || lessonLockRef.current) {
      return false;
    }
    courseActionLockRef.current = true;
    setPendingAction('delete-lessons');
    const courseId = selectedCourse.id;
    const lessonIds = lessons
      .filter((l) => l.course_id === courseId)
      .map((l) => l.id);
    try {
      const res = await api.deleteCourseLessons(courseId);
      for (const lid of lessonIds) {
        unsyncedSecondsRef.current.delete(lid);
        pendingProgressRef.current.delete(lid);
        pendingReflushRef.current.delete(lid);
        lessonResetEpochRef.current.set(
          lid,
          (lessonResetEpochRef.current.get(lid) || 0) + 1
        );
        removeCachedLessonMarkdownText(lid);
      }
      removeOfflineLessonEntries(lessonIds);
      setLessons([]);
      if (res.course) {
        updateSelectedCourse(applyReadingSummaryToCourse(res.course, []));
      }
      notify('info', `Deleted ${res.deletedCount} lesson(s).`);
      return true;
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : 'Failed to delete lessons.'
      );
      return false;
    } finally {
      courseActionLockRef.current = false;
      setPendingAction(null);
    }
  }, [applyReadingSummaryToCourse, lessons, notify, selectedCourse, updateSelectedCourse]);

  const clearLessonReading = useCallback(
    async (lesson: Lesson): Promise<boolean> => {
      if (lessonLockRef.current || courseActionLockRef.current) return false;
      lessonLockRef.current = true;
      setBusyLesson({ lessonId: lesson.id, action: 'clear-reading' });
      try {
        lessonResetEpochRef.current.set(
          lesson.id,
          (lessonResetEpochRef.current.get(lesson.id) || 0) + 1
        );
        unsyncedSecondsRef.current.delete(lesson.id);
        pendingProgressRef.current.delete(lesson.id);
        pendingReflushRef.current.delete(lesson.id);
        removeOfflineLessonEntries([lesson.id]);

        const res = await api.clearLessonReadingActivity(lesson.id);
        setLessons((prevLessons) => {
          const nextLessons = prevLessons.map((item) =>
            item.id === res.lesson.id ? res.lesson : item
          );
          if (res.course) {
            updateSelectedCourse(
              applyReadingSummaryToCourse(res.course, nextLessons)
            );
          }
          return nextLessons;
        });
        notify('info', `Cleared reading activity for ${lesson.filename}.`);
        return true;
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to clear reading activity.'
        );
        return false;
      } finally {
        lessonLockRef.current = false;
        setBusyLesson(null);
      }
    },
    [applyReadingSummaryToCourse, notify, updateSelectedCourse]
  );

  const clearCourseReading = useCallback(
    async (scope: 'pdf' | 'all' = 'all'): Promise<boolean> => {
      if (!selectedCourse || courseActionLockRef.current) return false;
      courseActionLockRef.current = true;
      setPendingAction('clear-reading');
      const courseId = selectedCourse.id;
      const lessonIds = lessons
        .filter((l) => l.course_id === courseId)
        .map((l) => l.id);
      try {
        coursePdfResetEpochRef.current.set(
          courseId,
          (coursePdfResetEpochRef.current.get(courseId) || 0) + 1
        );
        unsyncedPdfSecondsRef.current.delete(courseId);
        pendingPdfReflushRef.current.delete(courseId);
        setOfflinePdfQueueEntry(courseId, null);

        if (scope === 'all') {
          for (const lid of lessonIds) {
            lessonResetEpochRef.current.set(
              lid,
              (lessonResetEpochRef.current.get(lid) || 0) + 1
            );
            unsyncedSecondsRef.current.delete(lid);
            pendingProgressRef.current.delete(lid);
            pendingReflushRef.current.delete(lid);
          }
          removeOfflineLessonEntries(lessonIds);
        }

        const res = await api.clearCourseReadingActivity(courseId, scope);
        const mergedLessons = mergePendingIntoLessons(res.lessons);
        setLessons(mergedLessons);
        updateSelectedCourse(
          applyReadingSummaryToCourse(res.course, mergedLessons)
        );
        notify(
          'info',
          scope === 'pdf'
            ? 'Cleared PDF reading activity.'
            : 'Cleared all reading activity.'
        );
        return true;
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to clear reading activity.'
        );
        return false;
      } finally {
        courseActionLockRef.current = false;
        setPendingAction(null);
      }
    },
    [
      applyReadingSummaryToCourse,
      lessons,
      mergePendingIntoLessons,
      notify,
      selectedCourse,
      updateSelectedCourse,
    ]
  );

  const deleteDeliveryLogEntry = useCallback(
    async (logId: number): Promise<boolean> => {
      if (!selectedCourse || logLockRef.current || courseActionLockRef.current) {
        return false;
      }
      logLockRef.current = true;
      setBusyLogId(logId);
      const courseId = selectedCourse.id;
      try {
        await api.deleteDeliveryLog(courseId, logId);
        setDeliveryLogs((prev) => prev.filter((item) => item.id !== logId));
        notify('info', 'Delivery log deleted.');
        return true;
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to delete log entry.'
        );
        return false;
      } finally {
        logLockRef.current = false;
        setBusyLogId(null);
      }
    },
    [notify, selectedCourse]
  );

  const clearDeliveryLogs = useCallback(async (): Promise<boolean> => {
    if (!selectedCourse || courseActionLockRef.current || logLockRef.current) {
      return false;
    }
    courseActionLockRef.current = true;
    setPendingAction('clear-history');
    const courseId = selectedCourse.id;
    try {
      const res = await api.clearCourseDeliveryLogs(courseId);
      setDeliveryLogs([]);
      notify('info', `Cleared ${res.deletedCount} history entry(s).`);
      return true;
    } catch (err) {
      notify(
        'error',
        err instanceof Error ? err.message : 'Failed to clear delivery history.'
      );
      return false;
    } finally {
      courseActionLockRef.current = false;
      setPendingAction(null);
    }
  }, [notify, selectedCourse]);

  const regenerateLesson = useCallback(
    async (lesson: Lesson) => {
      if (lessonLockRef.current) return;
      if (
        lesson.status === 'delivered' &&
        !window.confirm(
          `${lesson.filename} was already delivered. Regenerate its content?`
        )
      ) {
        return;
      }
      lessonLockRef.current = true;
      setBusyLesson({ lessonId: lesson.id, action: 'regenerate' });
      try {
        const { lesson: updated } = await api.regenerateLesson(lesson.id);
        const merged = mergePendingIntoLesson(updated);
        setLessons((prev) =>
          prev.map((l) => (l.id === merged.id ? merged : l))
        );
        notify('success', `Regenerated ${updated.filename}.`);
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to regenerate lesson.'
        );
      } finally {
        lessonLockRef.current = false;
        setBusyLesson(null);
      }
    },
    [notify]
  );

  const sendLessonNow = useCallback(
    async (lesson: Lesson) => {
      if (lessonLockRef.current) return;
      lessonLockRef.current = true;
      setBusyLesson({ lessonId: lesson.id, action: 'send' });
      try {
        const res = await api.sendLessonNow(lesson.id);
        const merged = mergePendingIntoLesson(res.lesson);
        setLessons((prev) => {
          const next = prev.map((l) => (l.id === merged.id ? merged : l));
          updateSelectedCourse(applyReadingSummaryToCourse(res.course, next));
          return next;
        });
        setDeliveryLogs(res.deliveryLogs);
        notify('success', `Delivered ${lesson.filename}.`);
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to deliver lesson.'
        );
        if (selectedCourse) {
          await refreshCourseDetail(selectedCourse.id).catch(() => {});
        }
      } finally {
        lessonLockRef.current = false;
        setBusyLesson(null);
      }
    },
    [notify, refreshCourseDetail, selectedCourse]
  );

  const resendLesson = useCallback(
    async (lesson: Lesson) => {
      if (lessonLockRef.current) return;
      lessonLockRef.current = true;
      setBusyLesson({ lessonId: lesson.id, action: 'resend' });
      try {
        const res = await api.resendLesson(lesson.id);
        const merged = mergePendingIntoLesson(res.lesson);
        setLessons((prev) => {
          const next = prev.map((l) => (l.id === merged.id ? merged : l));
          updateSelectedCourse(applyReadingSummaryToCourse(res.course, next));
          return next;
        });
        setDeliveryLogs(res.deliveryLogs);
        notify('success', `Resent ${lesson.filename} to Telegram.`);
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to resend lesson.'
        );
        if (selectedCourse) {
          await refreshCourseDetail(selectedCourse.id).catch(() => {});
        }
      } finally {
        lessonLockRef.current = false;
        setBusyLesson(null);
      }
    },
    [notify, refreshCourseDetail, selectedCourse]
  );

  const overrideCourseSchedule = useCallback(
    async (payload: {
      next_delivery_date?: string;
      next_delivery_time?: string;
      daily_send_time?: string;
      timezone?: string;
      next_due_day?: number | null;
    }) => {
      if (!selectedCourse || courseActionLockRef.current) return false;
      courseActionLockRef.current = true;
      setPendingAction('schedule');
      try {
        const { course } = await api.overrideCourseSchedule(
          selectedCourse.id,
          payload
        );
        updateSelectedCourse(course);
        notify('success', 'Delivery schedule updated.');
        return true;
      } catch (err) {
        notify(
          'error',
          err instanceof Error ? err.message : 'Failed to update schedule.'
        );
        return false;
      } finally {
        courseActionLockRef.current = false;
        setPendingAction(null);
      }
    },
    [notify, selectedCourse, updateSelectedCourse]
  );

  const recordLessonReading = useCallback(
    (
      lessonId: string,
      update: {
        readProgress?: number;
        deltaSeconds?: number;
        allowDecrease?: boolean;
      }
    ) => {
      const deltaSecs =
        update.deltaSeconds !== undefined && update.deltaSeconds > 0
          ? Math.round(update.deltaSeconds)
          : 0;
      const hasProg = update.readProgress !== undefined;
      const clampedProg = hasProg
        ? Math.min(100, Math.max(0, Math.round(update.readProgress!)))
        : undefined;

      if (deltaSecs === 0 && clampedProg === undefined) return;

      if (deltaSecs > 0) {
        unsyncedSecondsRef.current.set(
          lessonId,
          (unsyncedSecondsRef.current.get(lessonId) || 0) + deltaSecs
        );
      }
      if (clampedProg !== undefined) {
        const prevPending = pendingProgressRef.current.get(lessonId);
        const nextVal = update.allowDecrease
          ? clampedProg
          : Math.max(prevPending?.value ?? 0, clampedProg);
        pendingProgressRef.current.set(lessonId, {
          value: nextVal,
          allowDecrease: update.allowDecrease || prevPending?.allowDecrease,
        });
      }

      const nowIso = new Date().toISOString();
      const persistedSecs = unsyncedSecondsRef.current.get(lessonId) || 0;
      const persistedProg = pendingProgressRef.current.get(lessonId);
      setOfflineLessonQueueEntry(lessonId, {
        deltaSeconds: persistedSecs,
        readProgress: persistedProg?.value,
        allowDecrease: persistedProg?.allowDecrease,
        lastReadAt: nowIso,
      });
      setLessons((prevLessons) => {
        let targetCourseId: string | null = null;
        let changed = false;

        const nextLessons = prevLessons.map((item) => {
          if (item.id !== lessonId) return item;
          targetCourseId = item.course_id;
          const nextProg =
            clampedProg !== undefined
              ? update.allowDecrease
                ? clampedProg
                : Math.max(item.read_progress || 0, clampedProg)
              : item.read_progress || 0;
          const nextSecs = Math.max(0, (item.reading_seconds || 0) + deltaSecs);
          if (
            nextProg === (item.read_progress || 0) &&
            nextSecs === (item.reading_seconds || 0)
          ) {
            return item;
          }
          changed = true;
          return {
            ...item,
            read_progress: nextProg,
            reading_seconds: nextSecs,
            last_read_at:
              deltaSecs > 0 || nextProg > 0 ? nowIso : item.last_read_at,
          };
        });

        if (!changed || !targetCourseId) return prevLessons;

        setSelectedCourse((prevCourse) => {
          if (!prevCourse || prevCourse.id !== targetCourseId) return prevCourse;
          const summary = computeCourseReadingStats(nextLessons, prevCourse);
          return {
            ...prevCourse,
            reading_progress: summary.progressPercent,
            total_reading_seconds: summary.totalReadingSeconds,
            lessons_count: summary.lessonsCount,
            lessons_read_count: summary.lessonsReadCount,
          };
        });
        setCourses((prevCourses) =>
          prevCourses.map((c) => {
            if (c.id !== targetCourseId) return c;
            const summary = computeCourseReadingStats(nextLessons, c);
            return {
              ...c,
              reading_progress: summary.progressPercent,
              total_reading_seconds: summary.totalReadingSeconds,
              lessons_count: summary.lessonsCount,
              lessons_read_count: summary.lessonsReadCount,
            };
          })
        );

        return nextLessons;
      });
    },
    []
  );

  const flushLessonReading = useCallback(
    async (lessonId: string, useKeepalive: boolean = false) => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      if (!useKeepalive && inFlightFlushRef.current.has(lessonId)) {
        pendingReflushRef.current.add(lessonId);
        return;
      }
      const deltaSeconds = unsyncedSecondsRef.current.get(lessonId) || 0;
      const pendingProg = pendingProgressRef.current.get(lessonId);
      if (deltaSeconds === 0 && !pendingProg) return;

      unsyncedSecondsRef.current.delete(lessonId);
      pendingProgressRef.current.delete(lessonId);
      setOfflineLessonQueueEntry(lessonId, null);
      inFlightFlushRef.current.add(lessonId);
      const startEpoch = lessonResetEpochRef.current.get(lessonId) || 0;

      try {
        const res = await api.recordLessonReading(
          lessonId,
          {
            delta_seconds: deltaSeconds,
            read_progress: pendingProg?.value,
            allow_decrease: pendingProg?.allowDecrease,
          },
          { keepalive: useKeepalive }
        );
        if ((lessonResetEpochRef.current.get(lessonId) || 0) !== startEpoch) {
          return;
        }

        const mergedLesson = mergePendingIntoLesson(res.lesson);
        setLessons((prevLessons) => {
          const nextLessons = prevLessons.map((item) =>
            item.id === mergedLesson.id ? mergedLesson : item
          );
          const courseToUpdate = res.course
            ? applyReadingSummaryToCourse(res.course, nextLessons)
            : null;
          if (courseToUpdate) {
            setSelectedCourse((prevCourse) =>
              prevCourse && prevCourse.id === courseToUpdate.id
                ? courseToUpdate
                : prevCourse
            );
            setCourses((prevCourses) =>
              prevCourses.map((c) =>
                c.id === courseToUpdate.id ? courseToUpdate : c
              )
            );
          }
          return nextLessons;
        });
      } catch {
        // Re-queue unsynced deltas in memory + localStorage so offline reading is preserved
        if (deltaSeconds > 0) {
          unsyncedSecondsRef.current.set(
            lessonId,
            (unsyncedSecondsRef.current.get(lessonId) || 0) + deltaSeconds
          );
        }
        if (pendingProg && !pendingProgressRef.current.has(lessonId)) {
          pendingProgressRef.current.set(lessonId, pendingProg);
        }
        const totalQueuedSecs = unsyncedSecondsRef.current.get(lessonId) || 0;
        const queuedProg = pendingProgressRef.current.get(lessonId);
        setOfflineLessonQueueEntry(lessonId, {
          deltaSeconds: totalQueuedSecs,
          readProgress: queuedProg?.value,
          allowDecrease: queuedProg?.allowDecrease,
          lastReadAt: new Date().toISOString(),
        });
      } finally {
        inFlightFlushRef.current.delete(lessonId);
        if (
          pendingReflushRef.current.delete(lessonId) &&
          ((unsyncedSecondsRef.current.get(lessonId) || 0) > 0 ||
            pendingProgressRef.current.has(lessonId))
        ) {
          void flushLessonReading(lessonId, false);
        }
      }
    },
    [applyReadingSummaryToCourse, mergePendingIntoLesson]
  );

  const recordCoursePdfReading = useCallback(
    (courseId: string, deltaSeconds: number) => {
      const deltaSecs =
        Number.isFinite(deltaSeconds) && deltaSeconds > 0
          ? Math.round(deltaSeconds)
          : 0;
      if (deltaSecs === 0) return;

      unsyncedPdfSecondsRef.current.set(
        courseId,
        (unsyncedPdfSecondsRef.current.get(courseId) || 0) + deltaSecs
      );

      const nowIso = new Date().toISOString();
      setOfflinePdfQueueEntry(courseId, {
        deltaSeconds: unsyncedPdfSecondsRef.current.get(courseId) || 0,
        lastReadAt: nowIso,
      });
      const applyPdfDelta = (c: Course): Course =>
        c.id === courseId
          ? {
              ...c,
              pdf_reading_seconds: Math.max(
                0,
                (c.pdf_reading_seconds || 0) + deltaSecs
              ),
              total_reading_seconds: Math.max(
                0,
                (c.total_reading_seconds || 0) + deltaSecs
              ),
              pdf_last_read_at: nowIso,
            }
          : c;

      setSelectedCourse((prev) => (prev ? applyPdfDelta(prev) : prev));
      setCourses((prev) => prev.map(applyPdfDelta));
    },
    []
  );

  const flushCoursePdfReading = useCallback(
    async (courseId: string, useKeepalive: boolean = false) => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        return;
      }
      if (!useKeepalive && inFlightPdfFlushRef.current.has(courseId)) {
        pendingPdfReflushRef.current.add(courseId);
        return;
      }
      const deltaSeconds = unsyncedPdfSecondsRef.current.get(courseId) || 0;
      if (deltaSeconds === 0) return;

      unsyncedPdfSecondsRef.current.delete(courseId);
      setOfflinePdfQueueEntry(courseId, null);
      inFlightPdfFlushRef.current.add(courseId);
      const startEpoch = coursePdfResetEpochRef.current.get(courseId) || 0;

      try {
        const res = await api.recordCoursePdfReading(
          courseId,
          { delta_seconds: deltaSeconds },
          { keepalive: useKeepalive }
        );
        if ((coursePdfResetEpochRef.current.get(courseId) || 0) !== startEpoch) {
          return;
        }
        setLessons((prevLessons) => {
          const isSameCourse =
            prevLessons.length > 0 && prevLessons[0].course_id === courseId;
          const mergedCourse = isSameCourse
            ? applyReadingSummaryToCourse(res.course, prevLessons)
            : (() => {
                const extraPdf =
                  unsyncedPdfSecondsRef.current.get(courseId) || 0;
                return {
                  ...res.course,
                  pdf_reading_seconds: Math.max(
                    0,
                    (res.course.pdf_reading_seconds || 0) + extraPdf
                  ),
                  total_reading_seconds: Math.max(
                    0,
                    (res.course.total_reading_seconds || 0) + extraPdf
                  ),
                };
              })();

          setSelectedCourse((prev) =>
            prev && prev.id === courseId ? mergedCourse : prev
          );
          setCourses((prev) =>
            prev.map((c) => (c.id === courseId ? mergedCourse : c))
          );
          return prevLessons;
        });
      } catch {
        unsyncedPdfSecondsRef.current.set(
          courseId,
          (unsyncedPdfSecondsRef.current.get(courseId) || 0) + deltaSeconds
        );
        setOfflinePdfQueueEntry(courseId, {
          deltaSeconds: unsyncedPdfSecondsRef.current.get(courseId) || 0,
          lastReadAt: new Date().toISOString(),
        });
      } finally {
        inFlightPdfFlushRef.current.delete(courseId);
        if (
          pendingPdfReflushRef.current.delete(courseId) &&
          (unsyncedPdfSecondsRef.current.get(courseId) || 0) > 0
        ) {
          void flushCoursePdfReading(courseId, false);
        }
      }
    },
    [applyReadingSummaryToCourse]
  );

  // Flush any persisted offline reading time whenever network reconnects or workspace unlocks
  useEffect(() => {
    if (!enabled) return;

    const flushAllOffline = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const lessonIds = new Set<string>([
        ...unsyncedSecondsRef.current.keys(),
        ...pendingProgressRef.current.keys(),
      ]);
      for (const lessonId of lessonIds) {
        void flushLessonReading(lessonId, false);
      }
      const courseIds = Array.from(unsyncedPdfSecondsRef.current.keys());
      for (const courseId of courseIds) {
        void flushCoursePdfReading(courseId, false);
      }
    };

    flushAllOffline();
    window.addEventListener('online', flushAllOffline);
    return () => window.removeEventListener('online', flushAllOffline);
  }, [enabled, flushCoursePdfReading, flushLessonReading]);

  return {
    courses,
    selectedCourseId,
    selectedCourse,
    lessons,
    deliveryLogs,
    isLoadingCourses,
    busyLesson,
    busyLogId,
    pendingAction,
    banner,
    clearBanner,
    notify,
    selectCourse,
    registerUploadedCourse,
    updateSelectedCourse,
    startCourse,
    retryFailedPdfPages,
    pauseCourse,
    resumeCourse,
    sendDueDayNow,
    overrideCourseSchedule,
    deleteSelectedCourse,
    deleteLesson,
    deleteAllCourseLessons,
    clearLessonReading,
    clearCourseReading,
    deleteDeliveryLogEntry,
    clearDeliveryLogs,
    regenerateLesson,
    sendLessonNow,
    resendLesson,
    refreshCourseDetail,
    recordLessonReading,
    flushLessonReading,
    recordCoursePdfReading,
    flushCoursePdfReading,
  };
}
