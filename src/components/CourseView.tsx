import React, { useState, useEffect, useCallback } from 'react';
import {
  ArrowLeft,
  ChevronRight,
  Folder,
  Play,
  FileText,
  Calendar,
  Clock,
  Search,
  X,
  Share2,
  RefreshCw,
  BookOpen,
  AlertTriangle,
  Radio,
  Award,
  ExternalLink,
  Send
} from 'lucide-react';
import type { Batch, ContentItem, BreadcrumbItem, CourseExtrasResponse } from '../types.ts';
import { formatDuration, formatDateTime, TELEGRAM_URL } from '../utils/helpers.ts';

interface CourseViewProps {
  batch: Batch;
  userId?: string;
  sessionId?: string;
  onBackToHome: () => void;
  onPlayVideo: (videoItem: ContentItem, playlist: ContentItem[]) => void;
  onOpenPdf: (pdfUrl: string, title: string) => void;
  onSessionExpired?: (reason?: string) => void;
}

type CourseTab = 'live' | 'content' | 'test';

export const CourseView: React.FC<CourseViewProps> = ({
  batch,
  userId,
  sessionId,
  onBackToHome,
  onPlayVideo,
  onOpenPdf,
  onSessionExpired
}) => {
  const [activeTab, setActiveTab] = useState<CourseTab>('content');
  const [navigationStack, setNavigationStack] = useState<BreadcrumbItem[]>([
    { id: '-1', title: batch.title }
  ]);
  const [items, setItems] = useState<ContentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [copiedToast, setCopiedToast] = useState(false);

  const [extras, setExtras] = useState<CourseExtrasResponse | null>(null);
  const [extrasLoading, setExtrasLoading] = useState(false);

  const currentFolder = navigationStack[navigationStack.length - 1];

  const fetchContents = useCallback(async () => {
    setLoading(true);
    setError(null);

    try {
      const params = new URLSearchParams({
        course_id: String(batch.id),
        parent_id: currentFolder.id,
        start: '0'
      });
      if (userId) params.set('user_id', userId);

      const headers: Record<string, string> = {};
      if (sessionId) headers['X-Session-Id'] = sessionId;

      const res = await fetch(`/api/folder_contents?${params.toString()}`, { headers });
      const json = await res.json().catch(() => ({}));
      if (res.status === 401 || json?.sessionExpired) {
        onSessionExpired?.(json?.error || json?.msg || 'Session has been terminated. Please login again.');
        return;
      }
      if (!res.ok) {
        const msg =
          res.status === 503
            ? json?.error || 'Vidyagram server returned 503 (Service Temporarily Unavailable). Please try again in a moment.'
            : json?.error || json?.message || `Failed to load course contents (${res.status})`;
        setError(msg);
        return;
      }

      if (json.status === 200 && Array.isArray(json.data)) {
        setItems(json.data);
      } else if (Array.isArray(json)) {
        setItems(json);
      } else {
        setItems([]);
      }
    } catch (err: unknown) {
      const e = err as Error;
      console.warn('Fetch contents warning:', e?.message || e);
      setError(e.message || 'Unable to load contents');
    } finally {
      setLoading(false);
    }
  }, [batch.id, currentFolder.id, userId, sessionId, onSessionExpired]);

  const fetchExtras = useCallback(async () => {
    setExtrasLoading(true);
    try {
      const params = new URLSearchParams({ course_id: String(batch.id) });
      if (userId) params.set('user_id', userId);
      const headers: Record<string, string> = {};
      if (sessionId) headers['X-Session-Id'] = sessionId;
      const res = await fetch(`/api/course_extras?${params.toString()}`, { headers });
      if (res.status === 401) {
        const errJson = await res.json().catch(() => ({}));
        onSessionExpired?.(errJson?.error || 'Session has been terminated. Please login again.');
        return;
      }
      if (res.ok) {
        const data = (await res.json()) as CourseExtrasResponse;
        setExtras(data);
      }
    } catch (err) {
      console.warn('Could not load live/test extras:', err);
    } finally {
      setExtrasLoading(false);
    }
  }, [batch.id, userId, sessionId, onSessionExpired]);

  useEffect(() => {
    setNavigationStack([{ id: '-1', title: batch.title }]);
    setExtras(null);
    setActiveTab('content');
  }, [batch.id, batch.title]);

  useEffect(() => {
    fetchContents();
    setSearchQuery('');
  }, [fetchContents]);

  useEffect(() => {
    if ((activeTab === 'live' || activeTab === 'test') && !extras && !extrasLoading) {
      fetchExtras();
    }
  }, [activeTab, extras, extrasLoading, fetchExtras]);

  const handleRefresh = () => {
    if (activeTab === 'content') {
      fetchContents();
    } else {
      fetchExtras();
    }
  };

  const handleFolderClick = (item: ContentItem) => {
    const title = item.Title || item.title || 'Subfolder';
    setNavigationStack((prev) => [...prev, { id: item.id, title }]);
  };

  const handleBreadcrumbClick = (index: number) => {
    setNavigationStack((prev) => prev.slice(0, index + 1));
  };

  const handleGoBack = () => {
    if (activeTab !== 'content') {
      setActiveTab('content');
      return;
    }
    if (navigationStack.length > 1) {
      setNavigationStack((prev) => prev.slice(0, -1));
    } else {
      onBackToHome();
    }
  };

  const handleShare = () => {
    try {
      navigator.clipboard?.writeText(window.location.href);
    } catch {}
    setCopiedToast(true);
    setTimeout(() => setCopiedToast(false), 2200);
  };

  // Split and filter items for Content tab
  const filteredItems = items.filter((item) => {
    if (!searchQuery.trim()) return true;
    const title = (item.Title || item.title || '').toLowerCase();
    return title.includes(searchQuery.toLowerCase().trim());
  });

  const folderItems = filteredItems.filter(
    (item) => (item.material_type || item.type || '').toUpperCase() === 'FOLDER'
  );
  const videoItems = filteredItems.filter(
    (item) => (item.material_type || item.type || '').toUpperCase() === 'VIDEO'
  );
  const pdfItems = filteredItems.filter((item) => {
    const type = (item.material_type || item.type || '').toUpperCase();
    return type === 'PDF' || type === 'NOTES';
  });

  const headerTitle =
    navigationStack.length > 1 ? currentFolder.title : batch.title;

  const renderVideoCard = (item: ContentItem, idx: number, playlist: ContentItem[], badgeText?: string) => {
    const title = item.Title || item.title || 'Untitled Lecture';
    const pdfUrl = item.pdf_link || item.file_link || item.download_link;
    const durationStr = formatDuration(item.duration, item.duration_in_secs);
    const dateStr = item.date_and_time || formatDateTime(item.event_date);
    const liveStatus = parseInt(String(item.live_status || 0), 10);
    const isLiveNow = liveStatus === 1;
    const isUpcoming = liveStatus === 2;

    return (
      <div
        key={item.id + idx}
        className="bg-[#0d0f15] hover:bg-[#12151f] border border-white/[0.07] rounded-2xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 transition-colors"
      >
        <div className="flex items-start sm:items-center gap-3.5 min-w-0 flex-1">
          <div
            onClick={() => !isUpcoming && onPlayVideo(item, playlist)}
            className="relative w-28 sm:w-36 aspect-video rounded-xl overflow-hidden bg-black flex-shrink-0 cursor-pointer border border-white/10"
          >
            {item.thumbnail ? (
              <img
                src={item.thumbnail}
                alt={title}
                referrerPolicy="no-referrer"
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full bg-[#151822] flex items-center justify-center text-zinc-400">
                <Play className="w-5 h-5 fill-current" />
              </div>
            )}
            {durationStr && (
              <div className="absolute bottom-1 right-1 bg-black/80 px-1.5 py-0.5 rounded text-[10px] font-mono text-white font-semibold">
                {durationStr}
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1">
            <h3
              onClick={() => !isUpcoming && onPlayVideo(item, playlist)}
              className="text-sm font-semibold text-white hover:text-zinc-200 transition-colors line-clamp-2 cursor-pointer leading-snug mb-1.5"
            >
              {title}
            </h3>
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-zinc-400">
              {isLiveNow && (
                <span className="text-rose-400 font-semibold uppercase tracking-wide text-[11px]">
                  Live Now
                </span>
              )}
              {isUpcoming && (
                <span className="text-amber-400 font-semibold uppercase tracking-wide text-[11px]">
                  Upcoming
                </span>
              )}
              {badgeText && !isLiveNow && !isUpcoming && (
                <span className="text-blue-400 font-medium text-[11px]">{badgeText}</span>
              )}
              {dateStr && (
                <span className="inline-flex items-center gap-1">
                  <Calendar className="w-3 h-3 text-zinc-500" />
                  {dateStr}
                </span>
              )}
              {item.teacherName && <span>· {item.teacherName}</span>}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-end sm:self-center shrink-0">
          {isUpcoming ? (
            <span className="px-3.5 py-2 rounded-xl bg-amber-500/10 text-amber-300 border border-amber-500/20 text-xs font-semibold inline-flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5" />
              Upcoming
            </span>
          ) : (
            <button
              onClick={() => onPlayVideo(item, playlist)}
              className="px-4 py-2 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] text-xs font-bold inline-flex items-center gap-1.5 transition-transform active:scale-[0.97]"
            >
              <Play className="w-3.5 h-3.5 fill-current" />
              <span>Watch</span>
            </button>
          )}

          {item.class_pdfs && item.class_pdfs.length > 0 ? (
            item.class_pdfs.map((cpdf, cIdx) => (
              <button
                key={cpdf.id + cIdx}
                onClick={() => onOpenPdf(cpdf.pdf_link, cpdf.title || `${title} - Notes`)}
                className="px-3 py-2 rounded-xl bg-[#161923] hover:bg-[#1e2230] text-zinc-200 border border-white/10 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
                title={cpdf.title || 'View Class Notes'}
              >
                <FileText className="w-3.5 h-3.5 text-blue-400" />
                <span>{item.class_pdfs!.length > 1 ? `Notes ${cIdx + 1}` : 'Notes'}</span>
              </button>
            ))
          ) : pdfUrl ? (
            <button
              onClick={() => onOpenPdf(pdfUrl, `${title} - Notes`)}
              className="px-3 py-2 rounded-xl bg-[#161923] hover:bg-[#1e2230] text-zinc-200 border border-white/10 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors"
              title="View Class Notes"
            >
              <FileText className="w-3.5 h-3.5 text-blue-400" />
              <span>Notes</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div className="w-full max-w-full overflow-x-clip min-h-screen bg-[#06070a]">
      {/* Sticky Top Batch Header */}
      <header className="sticky top-0 z-40 w-full nav-glass">
        <div className="max-w-4xl mx-auto px-3 sm:px-4 h-14 flex items-center justify-between gap-2 sm:gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              onClick={handleGoBack}
              className="w-9 h-9 rounded-xl flex items-center justify-center text-zinc-200 hover:text-white hover:bg-white/[0.06] transition-colors shrink-0"
              aria-label="Back"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <h1 className="text-sm sm:text-base font-semibold text-white truncate">
              {headerTitle}
            </h1>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {copiedToast && (
              <span className="text-[11px] text-emerald-400 font-medium px-2">Copied</span>
            )}
            <button
              onClick={handleShare}
              className="w-9 h-9 rounded-xl flex items-center justify-center text-zinc-400 hover:text-white hover:bg-white/[0.06] transition-colors"
              title="Share Batch"
              aria-label="Share"
            >
              <Share2 className="w-4 h-4" />
            </button>
            <button
              onClick={handleRefresh}
              className="w-9 h-9 rounded-xl flex items-center justify-center text-zinc-300 hover:text-white hover:bg-white/[0.06] transition-colors"
              title="Refresh"
              aria-label="Refresh"
            >
              <RefreshCw
                className={`w-4 h-4 ${(loading || extrasLoading) ? 'animate-spin' : ''}`}
              />
            </button>
          </div>
        </div>
      </header>

      <div className="max-w-4xl mx-auto px-3 sm:px-4 pt-4 pb-24 w-full min-w-0">
        {/* 3-Tab Segmented Switcher: Live | Content | Test */}
        <div className="bg-[#0d0f15] border border-white/[0.07] rounded-2xl p-1 grid grid-cols-3 gap-1 mb-5 w-full">
          <button
            type="button"
            onClick={() => setActiveTab('live')}
            className={`min-w-0 py-2.5 px-2 sm:px-3 rounded-xl text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 sm:gap-2 transition-colors ${
              activeTab === 'live'
                ? 'bg-[#1a1d26] text-white border border-white/[0.08]'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Radio className="w-4 h-4 text-rose-500 shrink-0" />
            <span className="truncate">Live</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('content')}
            className={`min-w-0 py-2.5 px-2 sm:px-3 rounded-xl text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 sm:gap-2 transition-colors ${
              activeTab === 'content'
                ? 'bg-[#1a1d26] text-white border border-white/[0.08]'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Folder className="w-4 h-4 text-amber-400 shrink-0" />
            <span className="truncate">Content</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('test')}
            className={`min-w-0 py-2.5 px-2 sm:px-3 rounded-xl text-xs sm:text-sm font-semibold flex items-center justify-center gap-1.5 sm:gap-2 transition-colors ${
              activeTab === 'test'
                ? 'bg-[#1a1d26] text-white border border-white/[0.08]'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Award className="w-4 h-4 text-blue-400 shrink-0" />
            <span className="truncate">Test</span>
          </button>
        </div>

        {/* TAB 1: LIVE */}
        {activeTab === 'live' && (
          <div className="space-y-6">
            {extrasLoading && !extras ? (
              <div className="space-y-3">
                {[1, 2, 3, 4].map((n) => (
                  <div key={n} className="h-24 rounded-2xl bg-[#0d0f15] border border-white/[0.05] skel" />
                ))}
              </div>
            ) : extras && (extras.live.length > 0 || extras.recent.length > 0) ? (
              <>
                {extras.live.length > 0 && (
                  <div>
                    <div className="flex items-center gap-2 mb-3 px-0.5">
                      <Radio className="w-4 h-4 text-rose-500" />
                      <h2 className="text-sm font-semibold text-rose-400">
                        Live & Upcoming ({extras.live.length})
                      </h2>
                    </div>
                    <div className="space-y-3">
                      {extras.live.map((item, idx) =>
                        renderVideoCard(item, idx, extras.live)
                      )}
                    </div>
                  </div>
                )}

                {extras.recent.length > 0 && (
                  <div>
                    <div className="flex items-center gap-2 mb-3 px-0.5">
                      <Play className="w-4 h-4 text-blue-400" />
                      <h2 className="text-sm font-semibold text-zinc-200">
                        Recent Live Classes ({extras.recent.length})
                      </h2>
                    </div>
                    <div className="space-y-3">
                      {extras.recent.map((item, idx) =>
                        renderVideoCard(item, idx, extras.recent, 'Recorded Live')
                      )}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="flex flex-col items-center justify-center py-16 text-center bg-[#0d0f15] rounded-2xl border border-white/[0.07] p-6">
                <Radio className="w-8 h-8 text-rose-500/70 mb-3" />
                <h3 className="text-white font-semibold text-base mb-1">No Live Classes Right Now</h3>
                <p className="text-zinc-400 text-xs max-w-xs mb-4">
                  Check the Content tab to browse all subject folders, recorded lectures, and PDF notes.
                </p>
                <button
                  onClick={() => setActiveTab('content')}
                  className="px-4 py-2 rounded-xl bg-white text-[#07080c] text-xs font-bold"
                >
                  Open Content
                </button>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: CONTENT */}
        {activeTab === 'content' && (
          <div>
            {/* Breadcrumb bar when inside subfolder */}
            {navigationStack.length > 1 && (
              <div className="flex items-center gap-1.5 overflow-x-auto hide-scroll pb-3 mb-3 text-xs text-zinc-400">
                {navigationStack.map((crumb, idx) => {
                  const isLast = idx === navigationStack.length - 1;
                  return (
                    <React.Fragment key={crumb.id + idx}>
                      <button
                        onClick={() => handleBreadcrumbClick(idx)}
                        className={`shrink-0 max-w-[180px] truncate transition-colors ${
                          isLast ? 'text-amber-400 font-semibold pointer-events-none' : 'hover:text-white'
                        }`}
                      >
                        {idx === 0 ? 'Root' : crumb.title}
                      </button>
                      {!isLast && <ChevronRight className="w-3.5 h-3.5 text-zinc-600 shrink-0" />}
                    </React.Fragment>
                  );
                })}
              </div>
            )}

            {/* Search bar when folder has items */}
            {items.length > 0 && !loading && !error && (
              <div className="relative mb-5">
                <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-zinc-500">
                  <Search className="w-4 h-4" />
                </div>
                <input
                  type="text"
                  placeholder="Search lectures, folders or notes..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full bg-[#0d0f15] border border-white/[0.08] text-white text-xs sm:text-sm rounded-xl pl-10 pr-9 py-2.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25"
                />
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    className="absolute inset-y-0 right-0 pr-3 flex items-center text-zinc-500 hover:text-white"
                  >
                    <X className="w-4 h-4" />
                  </button>
                )}
              </div>
            )}

            {/* Loading Skeletons */}
            {loading && (
              <div className="space-y-3">
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <div
                    key={n}
                    className="h-[72px] rounded-2xl bg-[#0d0f15] border border-white/[0.05] skel"
                  />
                ))}
              </div>
            )}

            {/* Error State */}
            {error && !loading && (
              <div className="flex flex-col items-center justify-center py-14 text-center bg-[#0d0f15] rounded-2xl border border-rose-500/20 p-6">
                <AlertTriangle className="w-8 h-8 text-rose-400 mb-3" />
                <h3 className="text-white font-semibold text-base mb-1">Failed to Load Content</h3>
                <p className="text-zinc-400 text-xs max-w-sm mb-4">{error}</p>
                <button
                  onClick={fetchContents}
                  className="px-5 py-2.5 rounded-xl bg-white text-[#07080c] text-xs font-bold inline-flex items-center gap-2"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Retry
                </button>
              </div>
            )}

            {/* Empty State */}
            {!loading && !error && filteredItems.length === 0 && (
              <div className="flex flex-col items-center justify-center py-16 text-center bg-[#0d0f15] rounded-2xl border border-white/[0.06] p-6">
                <BookOpen className="w-8 h-8 text-zinc-500 mb-3" />
                <h3 className="text-white font-semibold text-base mb-1">No Items Found</h3>
                <p className="text-zinc-400 text-xs max-w-xs mb-4">
                  {searchQuery
                    ? `No lectures or notes match "${searchQuery}".`
                    : 'This folder does not contain any materials currently.'}
                </p>
                {searchQuery ? (
                  <button
                    onClick={() => setSearchQuery('')}
                    className="text-xs text-white font-semibold hover:underline"
                  >
                    Clear Search
                  </button>
                ) : (
                  <div className="flex flex-wrap items-center justify-center gap-2.5">
                    <button
                      onClick={handleGoBack}
                      className="px-4 py-2 rounded-xl bg-white text-[#07080c] text-xs font-bold inline-flex items-center gap-1.5"
                    >
                      <ArrowLeft className="w-3.5 h-3.5" />
                      <span>{navigationStack.length > 1 ? 'Back to Folder' : 'All Batches'}</span>
                    </button>
                    <button
                      onClick={fetchContents}
                      className="px-4 py-2 rounded-xl bg-white/5 hover:bg-white/10 text-zinc-200 border border-white/10 text-xs font-semibold inline-flex items-center gap-1.5"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Refresh</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Content Sections */}
            {!loading && !error && filteredItems.length > 0 && (
              <div className="space-y-6">
                {/* 1. Folders Section */}
                {folderItems.length > 0 && (
                  <div>
                    <div className="flex items-center gap-2 mb-3 px-0.5">
                      <Folder className="w-4 h-4 text-amber-400" />
                      <h2 className="text-sm font-semibold text-amber-400">
                        Folders ({folderItems.length})
                      </h2>
                    </div>

                    <div className="space-y-2.5">
                      {folderItems.map((item, idx) => {
                        const title = item.Title || item.title || 'Untitled';
                        const videoCount = parseInt(String(item.videos_count || 0), 10);
                        const fileCount = parseInt(String(item.files_count || 0), 10);
                        const parts: string[] = [];
                        if (videoCount > 0) parts.push(`${videoCount} Videos`);
                        if (fileCount > 0) parts.push(`${fileCount} Notes`);
                        const countText = parts.length > 0 ? parts.join(' • ') : 'Open Folder';

                        return (
                          <div
                            key={item.id + idx}
                            onClick={() => handleFolderClick(item)}
                            className="bg-[#0d0f15] hover:bg-[#131620] border border-white/[0.06] rounded-2xl p-3.5 sm:p-4 flex items-center justify-between gap-3.5 cursor-pointer transition-colors"
                          >
                            <div className="flex items-center gap-3.5 min-w-0">
                              <div className="w-11 h-11 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center shrink-0 text-amber-400">
                                <Folder className="w-5 h-5" />
                              </div>
                              <div className="min-w-0">
                                <h3 className="text-sm sm:text-[15px] font-semibold text-white truncate">
                                  {title}
                                </h3>
                                <p className="text-xs text-zinc-400 mt-0.5 tabular-nums">
                                  {countText}
                                </p>
                              </div>
                            </div>

                            <ChevronRight className="w-4 h-4 text-zinc-500 shrink-0" />
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 2. Videos Section */}
                {videoItems.length > 0 && (
                  <div>
                    <div className="flex items-center gap-2 mb-3 px-0.5">
                      <Play className="w-4 h-4 text-blue-400" />
                      <h2 className="text-sm font-semibold text-zinc-200">
                        Videos ({videoItems.length})
                      </h2>
                    </div>

                    <div className="space-y-3">
                      {videoItems.map((item, idx) => renderVideoCard(item, idx, videoItems))}
                    </div>
                  </div>
                )}

                {/* 3. Notes / PDFs Section */}
                {pdfItems.length > 0 && (
                  <div>
                    <div className="flex items-center gap-2 mb-3 px-0.5">
                      <FileText className="w-4 h-4 text-blue-400" />
                      <h2 className="text-sm font-semibold text-zinc-200">
                        Notes & PDFs ({pdfItems.length})
                      </h2>
                    </div>

                    <div className="space-y-2.5">
                      {pdfItems.map((item, idx) => {
                        const title = item.Title || item.title || 'PDF Document';
                        const pdfUrl = item.pdf_link || item.file_link || item.download_link;
                        const dateStr = formatDateTime(item.event_date);

                        return (
                          <div
                            key={item.id + idx}
                            className="bg-[#0d0f15] hover:bg-[#131620] border border-white/[0.06] rounded-2xl p-3.5 sm:p-4 flex items-center justify-between gap-3.5 transition-colors"
                          >
                            <div className="flex items-center gap-3.5 min-w-0">
                              <div className="w-11 h-11 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center shrink-0 text-blue-400">
                                <FileText className="w-5 h-5" />
                              </div>
                              <div className="min-w-0">
                                <h3
                                  onClick={() => pdfUrl && onOpenPdf(pdfUrl, title)}
                                  className="text-sm font-semibold text-white hover:text-zinc-200 truncate cursor-pointer"
                                >
                                  {title}
                                </h3>
                                <p className="text-xs text-zinc-400 mt-0.5">
                                  {dateStr || 'Study Material & Notes'}
                                </p>
                              </div>
                            </div>

                            <button
                              onClick={() => pdfUrl && onOpenPdf(pdfUrl, title)}
                              className="px-3.5 py-2 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] text-xs font-bold shrink-0 transition-transform active:scale-[0.97]"
                            >
                              Open PDF
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* 4. Useful Links Section (matches screenshot bottom section) */}
                <div>
                  <div className="flex items-center gap-2 mb-3 px-0.5">
                    <ExternalLink className="w-4 h-4 text-blue-400" />
                    <h2 className="text-sm font-semibold text-blue-400">
                      Useful Links
                    </h2>
                  </div>

                  <a
                    href={TELEGRAM_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="bg-[#0d0f15] hover:bg-[#131620] border border-white/[0.06] rounded-2xl p-3.5 sm:p-4 flex items-center justify-between gap-3.5 transition-colors"
                  >
                    <div className="flex items-center gap-3.5 min-w-0">
                      <div className="w-11 h-11 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center shrink-0 text-emerald-400">
                        <Send className="w-5 h-5" />
                      </div>
                      <div className="min-w-0">
                        <h3 className="text-sm sm:text-[15px] font-semibold text-white truncate">
                          Telegram Channel
                        </h3>
                        <p className="text-xs text-zinc-400 mt-0.5 truncate">
                          Daily class PDFs & batch updates
                        </p>
                      </div>
                    </div>

                    <ChevronRight className="w-4 h-4 text-zinc-500 shrink-0" />
                  </a>
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: TEST */}
        {activeTab === 'test' && (
          <div className="space-y-4">
            {extrasLoading && !extras ? (
              <div className="space-y-3">
                {[1, 2, 3, 4].map((n) => (
                  <div key={n} className="h-20 rounded-2xl bg-[#0d0f15] border border-white/[0.05] skel" />
                ))}
              </div>
            ) : extras && extras.tests.length > 0 ? (
              <div>
                <div className="flex items-center gap-2 mb-3 px-0.5">
                  <Award className="w-4 h-4 text-blue-400" />
                  <h2 className="text-sm font-semibold text-blue-400">
                    Practice Tests ({extras.tests.length})
                  </h2>
                </div>
                <div className="space-y-2.5">
                  {extras.tests.map((test, idx) => (
                    <div
                      key={test.id + idx}
                      className="bg-[#0d0f15] border border-white/[0.06] rounded-2xl p-4 flex items-center justify-between gap-3.5"
                    >
                      <div className="flex items-center gap-3.5 min-w-0">
                        <div className="w-11 h-11 rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center shrink-0 text-blue-400">
                          <Award className="w-5 h-5" />
                        </div>
                        <div className="min-w-0">
                          <h3 className="text-sm font-semibold text-white truncate">
                            {test.title}
                          </h3>
                          <p className="text-xs text-zinc-400 mt-0.5 tabular-nums">
                            {[
                              test.questions > 0 ? `${test.questions} Questions` : '',
                              test.marks > 0 ? `${test.marks} Marks` : '',
                              test.durationMins > 0 ? `${test.durationMins} mins` : ''
                            ]
                              .filter(Boolean)
                              .join(' · ') || 'Class Test'}
                          </p>
                          {test.classTitle && (
                            <p className="text-[11px] text-zinc-500 truncate mt-0.5">
                              Lecture: {test.classTitle}
                            </p>
                          )}
                        </div>
                      </div>

                      {test.classId && (
                        <button
                          onClick={() => {
                            const matched = extras.recent.find((v) => v.id === test.classId);
                            if (matched) {
                              onPlayVideo(matched, extras.recent);
                            } else if (test.classId) {
                              const fallbackItem: ContentItem = {
                                id: test.classId,
                                course_id: String(batch.id),
                                title: test.classTitle || test.title,
                                material_type: 'VIDEO'
                              };
                              onPlayVideo(fallbackItem, [fallbackItem]);
                            }
                          }}
                          className="px-3.5 py-2 rounded-xl bg-[#161923] hover:bg-[#1e2230] text-zinc-200 border border-white/10 text-xs font-semibold shrink-0"
                        >
                          Lecture
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-16 text-center bg-[#0d0f15] rounded-2xl border border-white/[0.07] p-6">
                <Award className="w-8 h-8 text-blue-400/70 mb-3" />
                <h3 className="text-white font-semibold text-base mb-1">No Tests Found</h3>
                <p className="text-zinc-400 text-xs max-w-xs mb-4">
                  No class quizzes or test series are attached to this batch yet.
                </p>
                <button
                  onClick={() => setActiveTab('content')}
                  className="px-4 py-2 rounded-xl bg-white text-[#07080c] text-xs font-bold"
                >
                  Browse Content
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
