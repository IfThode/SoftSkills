import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  Clock,
  FileText,
  History,
  Info,
  ListChecks,
  SlidersHorizontal,
  Upload,
  X,
} from 'lucide-react';
import { api } from './api/client';
import { AiChatWidget } from './components/AiChatWidget/AiChatWidget';
import { CourseSetup } from './components/CourseSetup/CourseSetup';
import { CourseSidebar } from './components/CourseSidebar/CourseSidebar';
import { CourseUploadModal } from './components/CourseUploadModal/CourseUploadModal';
import { DeliveryHistory } from './components/DeliveryHistory/DeliveryHistory';
import { GeminiKeysModal } from './components/GeminiKeysModal/GeminiKeysModal';
import { InstallAppModal } from './components/InstallAppModal/InstallAppModal';
import { KeyboardShortcutsModal } from './components/KeyboardShortcutsModal/KeyboardShortcutsModal';
import { LessonPreviewModal } from './components/LessonPreviewModal/LessonPreviewModal';
import { LessonWorkspace } from './components/LessonWorkspace/LessonWorkspace';
import { LoginGate } from './components/LoginModal/LoginGate';
import { LoginModal } from './components/LoginModal/LoginModal';
import { PdfPreviewPanel } from './components/PdfPreviewPanel/PdfPreviewPanel';
import { ReadingTimePanel } from './components/ReadingTimePanel/ReadingTimePanel';
import { ScheduleBanner } from './components/ScheduleBanner/ScheduleBanner';
import { TopBar } from './components/TopBar/TopBar';
import { useAuth } from './hooks/useAuth';
import { useCourseWorkspace } from './hooks/useCourseWorkspace';
import { usePwaInstall } from './hooks/usePwaInstall';
import { useTheme } from './hooks/useTheme';
import type { HealthStatus, Lesson } from './types/course';
import {
  computeCourseReadingStats,
  formatHoursMinutes,
} from './utils/readingTime';

type WorkspaceTab = 'setup' | 'lessons' | 'hours' | 'history';

const WORKSPACE_TABS: WorkspaceTab[] = ['setup', 'lessons', 'hours', 'history'];
const SIDEBAR_PIN_KEY = 'course-telegram-sidebar-pinned';

function readPinnedSidebarPref(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_PIN_KEY) === 'true';
  } catch {
    return false;
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return false;
}

export function App() {
  const auth = useAuth();
  const wsEnabled = !auth.isCheckingAuth && !auth.isLocked;
  const ws = useCourseWorkspace(wsEnabled);
  const { theme, toggleTheme } = useTheme();
  const pwa = usePwaInstall();

  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('setup');
  const [isPdfOpen, setIsPdfOpen] = useState(false);

  const [isSidebarPinned, setIsSidebarPinned] = useState<boolean>(readPinnedSidebarPref);
  const [isSidebarHovered, setIsSidebarHovered] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const [isUploadOpen, setIsUploadOpen] = useState(false);
  const [isKeysOpen, setIsKeysOpen] = useState(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [isLoginOpen, setIsLoginOpen] = useState(false);
  const [previewLesson, setPreviewLesson] = useState<Lesson | null>(null);

  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tabRefs = useRef<Record<WorkspaceTab, HTMLButtonElement | null>>({
    setup: null,
    lessons: null,
    hours: null,
    history: null,
  });

  const hasPdfPreview = ws.selectedCourse?.source_type === 'pdf';

  useEffect(() => {
    setPreviewLesson(null);
    setIsPdfOpen(false);
  }, [ws.selectedCourseId]);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const refreshHealth = useCallback(() => {
    void api
      .getHealth()
      .then((res) => setHealth(res))
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!auth.isLocked) {
      refreshHealth();
    }
  }, [auth.isLocked, refreshHealth]);

  const handleSidebarHoverEnter = useCallback(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    if (!isSidebarPinned) {
      setIsSidebarHovered(true);
    }
  }, [isSidebarPinned]);

  const handleSidebarHoverLeave = useCallback(() => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    if (!isSidebarPinned) {
      hoverTimerRef.current = setTimeout(() => {
        setIsSidebarHovered(false);
      }, 150);
    }
  }, [isSidebarPinned]);

  const togglePinSidebar = useCallback(() => {
    setIsSidebarPinned((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(SIDEBAR_PIN_KEY, String(next));
      } catch {
        // Ignore storage error
      }
      if (!next) {
        setIsSidebarHovered(false);
      }
      return next;
    });
  }, []);

  const handleHamburgerClick = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024) {
      setMobileSidebarOpen((v) => !v);
    } else {
      togglePinSidebar();
    }
  }, [togglePinSidebar]);

  function activateTab(tab: WorkspaceTab, moveFocus: boolean = false) {
    setActiveTab(tab);
    if (moveFocus) {
      requestAnimationFrame(() => tabRefs.current[tab]?.focus());
    }
  }

  function handleTabKeyDown(e: React.KeyboardEvent, currentTab: WorkspaceTab) {
    const idx = WORKSPACE_TABS.indexOf(currentTab);
    if (idx === -1) return;

    if (e.key === 'ArrowRight') {
      e.preventDefault();
      activateTab(WORKSPACE_TABS[(idx + 1) % WORKSPACE_TABS.length], true);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      activateTab(
        WORKSPACE_TABS[(idx - 1 + WORKSPACE_TABS.length) % WORKSPACE_TABS.length],
        true
      );
    } else if (e.key === 'Home') {
      e.preventDefault();
      activateTab(WORKSPACE_TABS[0], true);
    } else if (e.key === 'End') {
      e.preventDefault();
      activateTab(WORKSPACE_TABS[WORKSPACE_TABS.length - 1], true);
    }
  }

  function openAndScrollPdfPreview() {
    if (!hasPdfPreview) return;
    setIsPdfOpen(true);
    requestAnimationFrame(() => {
      document
        .getElementById('pdf-preview-bar')
        ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  useEffect(() => {
    function handleGlobalKeyDown(e: KeyboardEvent) {
      if (auth.isLocked) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        if (!ws.selectedCourse) return;
        e.preventDefault();
        if (activeTab !== 'setup') {
          setActiveTab('setup');
          requestAnimationFrame(() => {
            const form = document.getElementById('course-setup-form') as HTMLFormElement | null;
            form?.requestSubmit();
          });
        } else {
          const form = document.getElementById('course-setup-form') as HTMLFormElement | null;
          form?.requestSubmit();
        }
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === 'Escape') {
        setIsSidebarHovered(false);
        setMobileSidebarOpen(false);
        return;
      }

      if (isEditableTarget(e.target)) return;

      const hasDialogOpen =
        isUploadOpen ||
        isKeysOpen ||
        isLoginOpen ||
        pwa.showManualHelp ||
        Boolean(previewLesson) ||
        Boolean(document.querySelector('[role="dialog"]'));

      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        if (isUploadOpen || isKeysOpen || isLoginOpen || previewLesson) return;
        e.preventDefault();
        setIsShortcutsOpen((v) => !v);
        return;
      }

      if (hasDialogOpen) return;

      const lower = e.key.toLowerCase();

      if (lower === 'b' || e.key === '[') {
        e.preventDefault();
        if (window.innerWidth < 1024) {
          setMobileSidebarOpen((v) => !v);
        } else {
          togglePinSidebar();
        }
        return;
      }

      if (e.key === '1') {
        e.preventDefault();
        setActiveTab('setup');
        return;
      }
      if (e.key === '2') {
        e.preventDefault();
        setActiveTab('lessons');
        return;
      }
      if (e.key === '3') {
        e.preventDefault();
        setActiveTab('hours');
        return;
      }
      if (e.key === '4') {
        e.preventDefault();
        setActiveTab('history');
        return;
      }

      if (lower === 'u') {
        e.preventDefault();
        setIsUploadOpen(true);
        return;
      }
      if (lower === 'm') {
        e.preventDefault();
        setIsKeysOpen(true);
        return;
      }
      if (lower === 'd') {
        e.preventDefault();
        toggleTheme();
        return;
      }
      if (lower === 'a') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('ctg:toggle-chat'));
        return;
      }

      if (!ws.selectedCourse) return;

      if (lower === 'p' && !e.shiftKey) {
        if (hasPdfPreview) {
          e.preventDefault();
          setIsPdfOpen((v) => !v);
        }
        return;
      }

      if (e.shiftKey && lower === 'p') {
        e.preventDefault();
        if (ws.selectedCourse.status === 'active') {
          void ws.pauseCourse();
        } else if (ws.selectedCourse.status === 'paused') {
          void ws.resumeCourse();
        }
        return;
      }

      if (e.shiftKey && lower === 's') {
        e.preventDefault();
        const st = ws.selectedCourse.status;
        if (st === 'draft' || st === 'ready' || st === 'error') {
          void ws.startCourse(false, false);
        } else if (
          (st === 'active' || st === 'paused') &&
          ws.selectedCourse.next_due_day !== null
        ) {
          void ws.sendDueDayNow(ws.selectedCourse.next_due_day);
        }
        return;
      }

      if (lower === 'o') {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent('ctg:toggle-schedule'));
        return;
      }

      if (lower === 'j' || lower === 'k') {
        if (ws.courses.length <= 1) return;
        e.preventDefault();
        const idx = ws.courses.findIndex((c) => c.id === ws.selectedCourseId);
        const nextIdx =
          lower === 'j'
            ? (idx + 1) % ws.courses.length
            : (idx - 1 + ws.courses.length) % ws.courses.length;
        ws.selectCourse(ws.courses[nextIdx].id);
      }
    }

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [
    activeTab,
    auth.isLocked,
    hasPdfPreview,
    isKeysOpen,
    isLoginOpen,
    isShortcutsOpen,
    isUploadOpen,
    previewLesson,
    pwa.showManualHelp,
    togglePinSidebar,
    toggleTheme,
    ws,
  ]);

  const deliveredCount = ws.lessons.filter(
    (l) => l.status === 'delivered'
  ).length;
  const readingSummary = computeCourseReadingStats(
    ws.lessons,
    ws.selectedCourse
  );
  const activePreviewLesson = previewLesson
    ? ws.lessons.find((l) => l.id === previewLesson.id) ?? null
    : null;

  return (
    <div className="app-shell">
      <TopBar
        health={health}
        onOpenKeysModal={() => setIsKeysOpen(true)}
        theme={theme}
        onToggleTheme={toggleTheme}
        onOpenMobileSidebar={handleHamburgerClick}
        onHamburgerMouseEnter={handleSidebarHoverEnter}
        onHamburgerMouseLeave={handleSidebarHoverLeave}
        isSidebarExpanded={isSidebarPinned || isSidebarHovered || mobileSidebarOpen}
        onOpenShortcuts={() => setIsShortcutsOpen(true)}
        isPwaInstalled={pwa.isInstalled}
        onInstallPwa={() => void pwa.triggerInstall()}
        authenticated={auth.authenticated}
        authUsername={auth.username}
        authLocked={auth.isLocked}
        onOpenLogin={() => {
          const gateInput = document.getElementById('gate-login-username') as HTMLInputElement | null;
          if (gateInput) {
            gateInput.focus();
          } else {
            setIsLoginOpen(true);
          }
        }}
        onLogout={() => void auth.logout()}
      />

      {!auth.isLocked && (
        <div className="mobile-course-bar" aria-label="Course switcher">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setMobileSidebarOpen(true)}
            aria-controls="course-sidebar"
            aria-expanded={mobileSidebarOpen}
            style={{ minWidth: 0, flex: 1, justifyContent: 'space-between' }}
          >
            <span
              className="serif-title"
              style={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {ws.selectedCourse
                ? ws.selectedCourse.name
                : `Courses (${ws.courses.length})`}
            </span>
            <ChevronDown size={15} aria-hidden="true" style={{ flexShrink: 0 }} />
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm btn-icon"
            onClick={() => setIsUploadOpen(true)}
            aria-label="Upload course"
            title="Upload course (U)"
          >
            <Upload size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      {auth.isCheckingAuth ? (
        <main className="workspace-main" style={{ paddingBottom: '24px' }}>
          <div className="workspace-content">
            <div className="card course-header-card" aria-hidden="true">
              <div className="skeleton-block" style={{ height: '28px', width: '48%' }} />
              <div className="skeleton-block" style={{ height: '18px', width: '72%' }} />
            </div>
          </div>
        </main>
      ) : auth.isLocked ? (
        <main className="workspace-main auth-lock-main">
          <LoginGate
            authConfigured={auth.authConfigured}
            onLogin={async (username, password) => {
              await auth.login(username, password);
              refreshHealth();
            }}
          />
        </main>
      ) : (
        <div className="workspace">
          <CourseSidebar
            courses={ws.courses}
            selectedCourseId={ws.selectedCourseId}
            isLoading={ws.isLoadingCourses}
            onSelectCourse={ws.selectCourse}
            onOpenUpload={() => setIsUploadOpen(true)}
            isPinned={isSidebarPinned}
            isExpanded={isSidebarHovered}
            onTogglePin={togglePinSidebar}
            onMouseEnterSidebar={handleSidebarHoverEnter}
            onMouseLeaveSidebar={handleSidebarHoverLeave}
            mobileOpen={mobileSidebarOpen}
            onCloseMobile={() => setMobileSidebarOpen(false)}
          />

          <main className="workspace-main">
            <div className="workspace-content">
              {ws.isLoadingCourses ? (
                <div className="panel-stack" aria-label="Loading workspace">
                  <div className="card course-header-card" aria-hidden="true">
                    <div className="skeleton-block" style={{ height: '28px', width: '48%' }} />
                    <div className="skeleton-block" style={{ height: '18px', width: '72%' }} />
                    <div className="skeleton-block" style={{ height: '44px', width: '100%' }} />
                  </div>
                  <div className="panel" aria-hidden="true">
                    <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      <div className="skeleton-block" style={{ height: '22px', width: '36%' }} />
                      <div className="skeleton-block" style={{ height: '120px', width: '100%' }} />
                    </div>
                  </div>
                </div>
              ) : !ws.selectedCourse ? (
                <div className="card empty-state">
                  <div className="empty-state-icon" aria-hidden="true">
                    <BookOpen size={22} />
                  </div>
                  <h2 className="empty-state-title">No courses uploaded</h2>
                  <button
                    type="button"
                    className="btn btn-primary btn-icon"
                    onClick={() => setIsUploadOpen(true)}
                    aria-label="Upload course"
                    title="Upload course (U)"
                  >
                    <Upload size={17} aria-hidden="true" />
                  </button>
                </div>
              ) : (
                <>
                  <ScheduleBanner
                    course={ws.selectedCourse}
                    lessonCount={ws.lessons.length}
                    deliveredCount={deliveredCount}
                    pendingAction={ws.pendingAction}
                    onStart={async (sendNow, rebuild) => {
                      const ok = await ws.startCourse(sendNow, rebuild);
                      if (ok) setActiveTab('lessons');
                    }}
                    onRetryFailedExtraction={ws.retryFailedPdfPages}
                    onPause={ws.pauseCourse}
                    onResume={ws.resumeCourse}
                    onSendDueDayNow={ws.sendDueDayNow}
                    onOverrideSchedule={ws.overrideCourseSchedule}
                    onCountdownDue={() => {
                      if (ws.selectedCourse) {
                        void ws.refreshCourseDetail(ws.selectedCourse.id).catch(() => {});
                      }
                    }}
                    onDeleteCourse={ws.deleteSelectedCourse}
                  />

                  {hasPdfPreview && (
                    <section
                      id="pdf-preview-bar"
                      className="pdf-bar-card"
                      aria-label="Original PDF Preview"
                    >
                      <button
                        type="button"
                        className="pdf-bar-trigger"
                        aria-expanded={isPdfOpen}
                        aria-controls="pdf-preview-body"
                        title="Toggle PDF Preview (P)"
                        onClick={() => setIsPdfOpen((v) => !v)}
                      >
                        <div className="pdf-bar-left">
                          <span className="pdf-bar-icon" aria-hidden="true">
                            <FileText size={16} />
                          </span>
                          <span className="pdf-bar-title">PDF</span>
                          <span className="tab-pill tabular">
                            {ws.selectedCourse.total_pages}p
                          </span>
                          <span
                            className="pdf-bar-filename"
                            title={ws.selectedCourse.original_filename}
                          >
                            {ws.selectedCourse.original_filename}
                          </span>
                        </div>

                        <div className="pdf-bar-right">
                          {(ws.selectedCourse.pdf_reading_seconds || 0) > 0 && (
                            <span className="tab-pill mono">
                              {formatHoursMinutes(ws.selectedCourse.pdf_reading_seconds || 0)}
                            </span>
                          )}
                          <ChevronDown
                            size={18}
                            className={`pdf-bar-chevron ${
                              isPdfOpen ? 'pdf-bar-chevron--open' : ''
                            }`}
                            aria-hidden="true"
                          />
                        </div>
                      </button>

                      {isPdfOpen && (
                        <div id="pdf-preview-body" className="pdf-bar-body">
                          <PdfPreviewPanel
                            course={ws.selectedCourse}
                            embedded={true}
                            isClearingPdfReading={ws.pendingAction === 'clear-reading'}
                            onRecordPdfReading={ws.recordCoursePdfReading}
                            onFlushPdfReading={ws.flushCoursePdfReading}
                            onClearPdfReading={() => ws.clearCourseReading('pdf')}
                          />
                        </div>
                      )}
                    </section>
                  )}

                  <div
                    className="tabs-bar"
                    role="tablist"
                    aria-label="Workspace sections"
                  >
                    <button
                      ref={(el) => {
                        tabRefs.current.setup = el;
                      }}
                      type="button"
                      role="tab"
                      id="tab-setup"
                      tabIndex={activeTab === 'setup' ? 0 : -1}
                      aria-selected={activeTab === 'setup'}
                      aria-controls="panel-setup"
                      title="Setup (1)"
                      className={`tab-btn ${activeTab === 'setup' ? 'tab-btn--active' : ''}`}
                      onClick={() => activateTab('setup')}
                      onKeyDown={(e) => handleTabKeyDown(e, 'setup')}
                    >
                      <SlidersHorizontal size={15} aria-hidden="true" />
                      <span>Setup</span>
                    </button>

                    <button
                      ref={(el) => {
                        tabRefs.current.lessons = el;
                      }}
                      type="button"
                      role="tab"
                      id="tab-lessons"
                      tabIndex={activeTab === 'lessons' ? 0 : -1}
                      aria-selected={activeTab === 'lessons'}
                      aria-controls="panel-lessons"
                      title="Lessons (2)"
                      className={`tab-btn ${activeTab === 'lessons' ? 'tab-btn--active' : ''}`}
                      onClick={() => activateTab('lessons')}
                      onKeyDown={(e) => handleTabKeyDown(e, 'lessons')}
                    >
                      <ListChecks size={15} aria-hidden="true" />
                      <span>Lessons</span>
                      <span className="tab-pill">{ws.lessons.length}</span>
                    </button>

                    <button
                      ref={(el) => {
                        tabRefs.current.hours = el;
                      }}
                      type="button"
                      role="tab"
                      id="tab-hours"
                      tabIndex={activeTab === 'hours' ? 0 : -1}
                      aria-selected={activeTab === 'hours'}
                      aria-controls="panel-hours"
                      title="Reading Time (3)"
                      className={`tab-btn ${activeTab === 'hours' ? 'tab-btn--active' : ''}`}
                      onClick={() => activateTab('hours')}
                      onKeyDown={(e) => handleTabKeyDown(e, 'hours')}
                    >
                      <Clock size={15} aria-hidden="true" />
                      <span>Reading</span>
                      {readingSummary.totalReadingSeconds > 0 && (
                        <span className="tab-pill mono">
                          {formatHoursMinutes(readingSummary.totalReadingSeconds)}
                        </span>
                      )}
                    </button>

                    <button
                      ref={(el) => {
                        tabRefs.current.history = el;
                      }}
                      type="button"
                      role="tab"
                      id="tab-history"
                      tabIndex={activeTab === 'history' ? 0 : -1}
                      aria-selected={activeTab === 'history'}
                      aria-controls="panel-history"
                      title="History (4)"
                      className={`tab-btn ${activeTab === 'history' ? 'tab-btn--active' : ''}`}
                      onClick={() => activateTab('history')}
                      onKeyDown={(e) => handleTabKeyDown(e, 'history')}
                    >
                      <History size={15} aria-hidden="true" />
                      <span>History</span>
                      <span className="tab-pill">{ws.deliveryLogs.length}</span>
                    </button>
                  </div>

                  {activeTab === 'setup' && (
                    <div role="tabpanel" id="panel-setup" aria-labelledby="tab-setup">
                      <CourseSetup
                        course={ws.selectedCourse}
                        onCourseUpdated={ws.updateSelectedCourse}
                        onNotify={ws.notify}
                      />
                    </div>
                  )}

                  {activeTab === 'lessons' && (
                    <div role="tabpanel" id="panel-lessons" aria-labelledby="tab-lessons">
                      <LessonWorkspace
                        lessons={ws.lessons}
                        deliveryLogs={ws.deliveryLogs}
                        busyLesson={ws.busyLesson}
                        pendingAction={ws.pendingAction}
                        isCourseGenerating={ws.selectedCourse.status === 'generating'}
                        onPreview={setPreviewLesson}
                        onRegenerate={ws.regenerateLesson}
                        onSendNow={ws.sendLessonNow}
                        onResend={ws.resendLesson}
                        onDeleteLesson={ws.deleteLesson}
                        onDeleteAllLessons={ws.deleteAllCourseLessons}
                      />
                    </div>
                  )}

                  {activeTab === 'hours' && (
                    <div role="tabpanel" id="panel-hours" aria-labelledby="tab-hours">
                      <ReadingTimePanel
                        course={ws.selectedCourse}
                        lessons={ws.lessons}
                        busyLesson={ws.busyLesson}
                        isClearing={ws.pendingAction === 'clear-reading'}
                        onPreviewLesson={setPreviewLesson}
                        onOpenPdfPreview={hasPdfPreview ? openAndScrollPdfPreview : undefined}
                        onGoToLessons={() => activateTab('lessons')}
                        onClearPdfReading={() => ws.clearCourseReading('pdf')}
                        onClearLessonReading={ws.clearLessonReading}
                        onClearAllReading={() => ws.clearCourseReading('all')}
                      />
                    </div>
                  )}

                  {activeTab === 'history' && (
                    <div role="tabpanel" id="panel-history" aria-labelledby="tab-history">
                      <DeliveryHistory
                        logs={ws.deliveryLogs}
                        busyLogId={ws.busyLogId}
                        isClearing={ws.pendingAction === 'clear-history'}
                        onDeleteLog={ws.deleteDeliveryLogEntry}
                        onClearAll={ws.clearDeliveryLogs}
                      />
                    </div>
                  )}
                </>
              )}
            </div>
          </main>
        </div>
      )}

      {ws.banner && (
        <div className="toast-region">
          <div
            className={`toast toast--${ws.banner.kind}`}
            role={ws.banner.kind === 'error' ? 'alert' : 'status'}
            aria-live={ws.banner.kind === 'error' ? 'assertive' : 'polite'}
          >
            <span className="toast-icon" aria-hidden="true">
              {ws.banner.kind === 'success' ? (
                <CheckCircle2 size={18} />
              ) : ws.banner.kind === 'error' ? (
                <AlertCircle size={18} />
              ) : (
                <Info size={18} />
              )}
            </span>
            <span className="toast-message">{ws.banner.message}</span>
            <button
              type="button"
              className="btn btn-secondary btn-xs btn-icon"
              aria-label="Dismiss"
              title="Dismiss"
              onClick={ws.clearBanner}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      <LoginModal
        isOpen={isLoginOpen}
        authConfigured={auth.authConfigured}
        isBlocking={false}
        onClose={() => setIsLoginOpen(false)}
        onLogin={async (username, password) => {
          await auth.login(username, password);
          setIsLoginOpen(false);
          refreshHealth();
        }}
      />

      {!auth.isLocked && (
        <>
          <CourseUploadModal
            isOpen={isUploadOpen}
            onClose={() => setIsUploadOpen(false)}
            onUploaded={(course) => {
              setIsUploadOpen(false);
              ws.registerUploadedCourse(course);
              setActiveTab('setup');
            }}
          />

          <GeminiKeysModal
            isOpen={isKeysOpen}
            onClose={() => setIsKeysOpen(false)}
            onKeysChanged={refreshHealth}
          />

          <KeyboardShortcutsModal
            isOpen={isShortcutsOpen}
            onClose={() => setIsShortcutsOpen(false)}
          />

          <LessonPreviewModal
            lesson={activePreviewLesson}
            lessons={ws.lessons}
            isClearingReading={
              Boolean(
                activePreviewLesson &&
                  ws.busyLesson?.lessonId === activePreviewLesson.id &&
                  ws.busyLesson.action === 'clear-reading'
              )
            }
            onSelectLesson={setPreviewLesson}
            onRecordReading={ws.recordLessonReading}
            onFlushReading={ws.flushLessonReading}
            onClearLessonReading={ws.clearLessonReading}
            onClose={() => setPreviewLesson(null)}
          />

          <AiChatWidget
            activeCourseId={ws.selectedCourseId}
            health={health}
            onSettingsChanged={refreshHealth}
          />
        </>
      )}

      <InstallAppModal
        isOpen={pwa.showManualHelp}
        guide={pwa.guide}
        onClose={pwa.closeManualHelp}
      />
    </div>
  );
}

export default App;
