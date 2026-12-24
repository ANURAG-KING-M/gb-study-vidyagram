/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo } from 'react';
import { Search, X, BookOpen, AlertCircle, RefreshCw } from 'lucide-react';
import { Navbar } from './components/Navbar.tsx';
import { BatchCard } from './components/BatchCard.tsx';
import { CourseView } from './components/CourseView.tsx';
import { VideoPlayerModal } from './components/VideoPlayerModal.tsx';
import { PdfViewerModal } from './components/PdfViewerModal.tsx';
import { TelegramModal } from './components/TelegramModal.tsx';
import { AboutModal } from './components/AboutModal.tsx';
import { LoginModal } from './components/LoginModal.tsx';
import type { Batch, ContentItem, UserSession } from './types.ts';

const LEGACY_ENROLLED_STORAGE_KEY = 'l2rstudy_enrolled';
const CATALOG_CACHE_KEY = 'l2rstudy_global_batch_catalog';

function getEnrolledStorageKey(userId: string): string {
  return `l2rstudy_enrolled_${String(userId || '').trim()}`;
}

function loadCachedCatalog(): Batch[] {
  try {
    const raw = localStorage.getItem(CATALOG_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is Batch => Boolean(item && item.id !== undefined && item.id !== null))
      .map((item) => ({
        id: item.id,
        title: String(item.title || 'Batch'),
        thumbnail: String(item.thumbnail || ''),
        category: String(item.category || 'All'),
        tag: String(item.tag || 'BATCH')
      }));
  } catch {
    return [];
  }
}

function persistCatalogCache(list: Batch[]): void {
  try {
    // Store only non-sensitive shared catalog metadata (never auth tokens or credentials)
    const sanitized = list.map((item) => ({
      id: item.id,
      title: String(item.title || 'Batch'),
      thumbnail: String(item.thumbnail || ''),
      category: String(item.category || 'All'),
      tag: String(item.tag || 'BATCH')
    }));
    localStorage.setItem(CATALOG_CACHE_KEY, JSON.stringify(sanitized));
  } catch {}
}

function mergeBatches(primary: Batch[] = [], secondary: Batch[] = []): Batch[] {
  const seen = new Set<string>();
  const out: Batch[] = [];
  for (const list of [primary, secondary]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || item.id === undefined || item.id === null) continue;
      const key = String(item.id).trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: item.id,
        title: String(item.title || 'Batch'),
        thumbnail: String(item.thumbnail || ''),
        category: String(item.category || 'All'),
        tag: String(item.tag || 'BATCH')
      });
    }
  }
  return out;
}

function mergeUniqueStrings(...groups: Array<string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const grp of groups) {
    if (!Array.isArray(grp)) continue;
    for (const raw of grp) {
      const val = String(raw || '').trim();
      if (!val || seen.has(val)) continue;
      seen.add(val);
      out.push(val);
    }
  }
  return out;
}

export default function App() {
  const [batches, setBatches] = useState<Batch[]>([]);
  const [loadingBatches, setLoadingBatches] = useState<boolean>(false);
  const [batchesError, setBatchesError] = useState<string | null>(null);

  const [currentTab, setCurrentTab] = useState<'new' | 'wishlist'>('new');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [searchQuery, setSearchQuery] = useState<string>('');

  const [enrolledIds, setEnrolledIds] = useState<string[]>([]);

  const [session, setSession] = useState<UserSession | null>(null);
  const [restoringSession, setRestoringSession] = useState<boolean>(true);

  const [activeBatch, setActiveBatch] = useState<Batch | null>(null);
  const [activeVideo, setActiveVideo] = useState<{
    item: ContentItem;
    playlist: ContentItem[];
  } | null>(null);
  const [activePdf, setActivePdf] = useState<{ url: string; title: string } | null>(null);
  const [showTelegramModal, setShowTelegramModal] = useState<boolean>(false);
  const [showAboutModal, setShowAboutModal] = useState<boolean>(false);
  const [showLoginModal, setShowLoginModal] = useState<boolean>(false);
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);

  const handleSessionExpired = React.useCallback((reason?: string) => {
    setActiveVideo(null);
    setActivePdf(null);
    setActiveBatch(null);
    setShowLoginModal(false);
    setBatches([]);
    setBatchesError(null);
    setEnrolledIds([]);
    setCurrentTab('new');
    setSelectedCategory('All');
    setSearchQuery('');
    setSession(null);
    setSessionNotice(
      reason || 'Your Vidyagram session was terminated or expired. Please sign in again.'
    );
    try {
      localStorage.removeItem('l2rstudy_session');
      localStorage.removeItem(LEGACY_ENROLLED_STORAGE_KEY);
      const url = new URL(window.location.href);
      url.searchParams.delete('id');
      url.searchParams.delete('courseId');
      window.history.replaceState({}, '', url.toString());
    } catch {}
  }, []);

  const persistEnrolledLocal = (userId: string, ids: string[]) => {
    if (!userId) return;
    try {
      localStorage.setItem(getEnrolledStorageKey(userId), JSON.stringify(ids));
    } catch {}
  };

  const fetchAccountBatches = React.useCallback(async (activeSession?: UserSession | null) => {
    if (!activeSession?.sessionId) {
      setBatches([]);
      setLoadingBatches(false);
      return;
    }

    setLoadingBatches(true);
    setBatchesError(null);
    try {
      const res = await fetch('/api/batches', {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'X-Session-Id': activeSession.sessionId }
      });
      const data = await res.json().catch(() => ({}));

      if (res.status === 401) {
        handleSessionExpired(data?.error || data?.msg);
        return;
      }

      if (res.status === 503) {
        setBatchesError(
          data?.error ||
            'Vidyagram server returned 503 (Service Temporarily Unavailable). Please try again in a moment.'
        );
        return;
      }

      if (!res.ok) {
        setBatchesError(data?.error || `Failed to load your batches (${res.status}).`);
        return;
      }

      const list: Batch[] = Array.isArray(data?.new) ? data.new : [];
      const merged = mergeBatches(list, loadCachedCatalog());
      setBatches(merged);
      if (merged.length > 0) {
        persistCatalogCache(merged);
      }
    } catch (err: unknown) {
      const e = err as Error;
      const cached = loadCachedCatalog();
      if (cached.length > 0) {
        setBatches(cached);
      }
      setBatchesError(e.message || 'Network error while fetching batches.');
    } finally {
      setLoadingBatches(false);
    }
  }, [handleSessionExpired]);

  // Check this device's 30-day HttpOnly session token on app startup
  useEffect(() => {
    let cancelled = false;

    async function init() {
      // Remove any legacy shared token/enrolled/catalog cache from localStorage
      try {
        localStorage.removeItem('l2rstudy_catalog_cache');
        localStorage.removeItem('l2rstudy_session');
        localStorage.removeItem(LEGACY_ENROLLED_STORAGE_KEY);
      } catch {}

      try {
        const sessRes = await fetch('/api/auth/session', {
          cache: 'no-store',
          credentials: 'same-origin',
          headers: { 'X-Requested-With': 'XMLHttpRequest' }
        });

        if (!cancelled && sessRes.ok) {
          const sessData = (await sessRes.json()) as {
            session?: UserSession;
            enrolledIds?: string[];
            batches?: Batch[];
          };
          if (sessData.session) {
            setSession(sessData.session);
            const mergedCatalog = mergeBatches(
              Array.isArray(sessData.batches) ? sessData.batches : [],
              loadCachedCatalog()
            );
            if (mergedCatalog.length > 0) {
              setBatches(mergedCatalog);
              persistCatalogCache(mergedCatalog);
            }
            if (Array.isArray(sessData.enrolledIds)) {
              const cleaned = mergeUniqueStrings(sessData.enrolledIds);
              setEnrolledIds(cleaned);
              persistEnrolledLocal(sessData.session.userId, cleaned);
            }
            setRestoringSession(false);
            await fetchAccountBatches(sessData.session);
            return;
          }
        }

        if (!cancelled && sessRes.status === 401) {
          const errJson = (await sessRes.json().catch(() => null)) as {
            reason?: string;
            msg?: string;
            error?: string;
          } | null;
          setSession(null);
          setEnrolledIds([]);
          // Show expiry notice only when an existing saved token expired or became invalid
          if (errJson?.reason === 'expired' || errJson?.reason === 'invalid') {
            setSessionNotice(
              errJson.msg || errJson.error || 'Your saved login session expired. Please sign in again.'
            );
          } else {
            setSessionNotice(null);
          }
        }
      } catch {
        if (!cancelled) {
          setSessionNotice('Could not reach the server to verify your saved login. Please try again.');
        }
      }

      if (!cancelled) {
        setRestoringSession(false);
      }
    }

    init();
    return () => {
      cancelled = true;
    };
  }, [fetchAccountBatches]);

  // Sync URL search params with active batch
  useEffect(() => {
    const syncFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      const idParam = params.get('id') || params.get('courseId');
      if (idParam && batches.length > 0) {
        const found = batches.find((b) => String(b.id) === String(idParam));
        if (found) setActiveBatch(found);
      } else if (!idParam) {
        setActiveBatch(null);
      }
    };
    syncFromUrl();
    window.addEventListener('popstate', syncFromUrl);
    return () => window.removeEventListener('popstate', syncFromUrl);
  }, [batches]);

  const handleToggleEnroll = (batchId: string | number) => {
    const idStr = String(batchId);
    setEnrolledIds((prev) => {
      const next = prev.includes(idStr)
        ? prev.filter((id) => id !== idStr)
        : [...prev, idStr];
      if (session?.userId) {
        persistEnrolledLocal(session.userId, next);
      }

      if (session?.sessionId) {
        fetch('/api/user/sync', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            'X-Session-Id': session.sessionId
          },
          body: JSON.stringify({
            sessionId: session.sessionId,
            enrolledIds: next
          })
        }).catch(() => {});
      }

      return next;
    });
  };

  const handleLoginSuccess = (payload: {
    session: UserSession;
    enrolledIds: string[];
    batches?: Batch[];
  }) => {
    // Clear previous account's UI/filter state while keeping the shared catalog visible
    setActiveVideo(null);
    setActivePdf(null);
    setActiveBatch(null);
    const mergedCatalog = mergeBatches(
      Array.isArray(payload.batches) ? payload.batches : [],
      loadCachedCatalog()
    );
    setBatches(mergedCatalog);
    if (mergedCatalog.length > 0) {
      persistCatalogCache(mergedCatalog);
    }
    setBatchesError(null);
    setCurrentTab('new');
    setSelectedCategory('All');
    setSearchQuery('');
    setSessionNotice(null);
    setSession(payload.session);

    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('id');
      url.searchParams.delete('courseId');
      window.history.replaceState({}, '', url.toString());
    } catch {}

    const nextEnrolled = mergeUniqueStrings(payload.enrolledIds);
    setEnrolledIds(nextEnrolled);
    persistEnrolledLocal(payload.session.userId, nextEnrolled);

    void fetchAccountBatches(payload.session);
  };

  const handleSyncNow = async () => {
    if (!session) return;
    await fetchAccountBatches(session);
    if (batchesError) {
      throw new Error(batchesError);
    }
  };

  const handleLogout = async () => {
    if (session?.sessionId) {
      try {
        await fetch('/api/auth/logout', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            'X-Session-Id': session.sessionId
          },
          body: JSON.stringify({ sessionId: session.sessionId })
        });
      } catch {}
    }
    setActiveVideo(null);
    setActivePdf(null);
    setActiveBatch(null);
    setShowLoginModal(false);
    setBatches([]);
    setBatchesError(null);
    setEnrolledIds([]);
    setCurrentTab('new');
    setSelectedCategory('All');
    setSearchQuery('');
    setSessionNotice(null);
    setSession(null);
    try {
      localStorage.removeItem('l2rstudy_session');
      localStorage.removeItem(LEGACY_ENROLLED_STORAGE_KEY);
      const url = new URL(window.location.href);
      url.searchParams.delete('id');
      url.searchParams.delete('courseId');
      window.history.replaceState({}, '', url.toString());
    } catch {}
  };

  const handleOpenBatch = (batch: Batch) => {
    setActiveBatch(batch);
    const url = new URL(window.location.href);
    url.searchParams.set('id', String(batch.id));
    window.history.pushState({}, '', url.toString());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleBackToHome = () => {
    setActiveBatch(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('id');
    url.searchParams.delete('courseId');
    window.history.pushState({}, '', url.toString());
  };

  const categories = [
    'All',
    'Maths Special',
    'English',
    'Reasoning',
    'GS & GK',
    'Science',
    'Railway & SSC',
    'Mastery & Computer'
  ];

  const filteredBatches = useMemo(() => {
    let list = batches;

    if (currentTab === 'wishlist') {
      list = list.filter((b) => enrolledIds.includes(String(b.id)));
    }

    if (selectedCategory !== 'All') {
      const cat = selectedCategory.toLowerCase();
      list = list.filter((b) => {
        const title = b.title.toLowerCase();
        if (cat.includes('math')) return title.includes('math');
        if (cat.includes('english'))
          return (
            title.includes('english') ||
            title.includes('vocab') ||
            title.includes('grammer') ||
            title.includes('comprehension')
          );
        if (cat.includes('reasoning')) return title.includes('reasoning');
        if (cat.includes('gs') || cat.includes('gk')) return title.includes('gs') || title.includes('gk');
        if (cat.includes('science')) return title.includes('science');
        if (cat.includes('railway') || cat.includes('ssc'))
          return (
            title.includes('railway') ||
            title.includes('vande') ||
            title.includes('ssc') ||
            title.includes('cgl') ||
            title.includes('chsl') ||
            title.includes('gd') ||
            title.includes('upsi') ||
            title.includes('police') ||
            title.includes('pet')
          );
        if (cat.includes('mastery') || cat.includes('computer'))
          return (
            title.includes('computer') ||
            title.includes('ai') ||
            title.includes('graphic') ||
            title.includes('editing')
          );
        return true;
      });
    }

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter((b) => b.title.toLowerCase().includes(q) || String(b.id).includes(q));
    }

    return list;
  }, [batches, currentTab, selectedCategory, searchQuery, enrolledIds]);

  const handlePlayVideo = (videoItem: ContentItem, playlist: ContentItem[]) => {
    setActiveVideo({ item: videoItem, playlist });
  };

  const currentVideoIndex = activeVideo
    ? activeVideo.playlist.findIndex((v) => v.id === activeVideo.item.id)
    : -1;
  const hasNextVideo =
    currentVideoIndex >= 0 && currentVideoIndex < (activeVideo?.playlist.length || 0) - 1;
  const hasPrevVideo = currentVideoIndex > 0;

  const handleNextVideo = () => {
    if (activeVideo && hasNextVideo) {
      setActiveVideo({
        item: activeVideo.playlist[currentVideoIndex + 1],
        playlist: activeVideo.playlist
      });
    }
  };

  const handlePrevVideo = () => {
    if (activeVideo && hasPrevVideo) {
      setActiveVideo({
        item: activeVideo.playlist[currentVideoIndex - 1],
        playlist: activeVideo.playlist
      });
    }
  };

  if (restoringSession) {
    return (
      <div className="min-h-screen w-full flex flex-col items-center justify-center p-4 page-bg text-zinc-200">
        <div className="w-10 h-10 rounded-full border-2 border-white/15 border-t-blue-400 animate-spin mb-4" />
        <p className="text-sm font-medium text-zinc-300">Restoring your Vidyagram session...</p>
      </div>
    );
  }

  if (!session) {
    return (
      <LoginModal
        isOpen={true}
        required={true}
        onClose={() => {}}
        session={null}
        enrolledCount={enrolledIds.length}
        onLoginSuccess={handleLoginSuccess}
        onSyncNow={handleSyncNow}
        onLogout={handleLogout}
        notice={sessionNotice}
      />
    );
  }

  return (
    <div className="min-h-screen w-full max-w-full overflow-x-clip flex flex-col font-sans page-bg text-zinc-100">
      {!activeBatch && (
        <Navbar
          currentTab={currentTab}
          onSelectTab={(tab) => {
            setCurrentTab(tab);
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
          enrolledCount={enrolledIds.length}
          totalBatchCount={batches.length}
          onGoHome={handleBackToHome}
          isInsideCourse={false}
          session={session}
          onOpenLoginModal={() => setShowLoginModal(true)}
        />
      )}

      <main
        className={
          activeBatch
            ? 'flex-1 w-full min-w-0 relative z-10 pb-16'
            : 'flex-1 w-full min-w-0 max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 pt-4 sm:pt-6 relative z-10 pb-16'
        }
      >
        {activeBatch ? (
          <CourseView
            batch={activeBatch}
            userId={session.userId}
            sessionId={session.sessionId}
            onBackToHome={handleBackToHome}
            onPlayVideo={handlePlayVideo}
            onOpenPdf={(url, title) => setActivePdf({ url, title })}
            onSessionExpired={handleSessionExpired}
          />
        ) : (
          <div className="w-full min-w-0">
            <div className="relative w-full mb-4 group">
              <div className="absolute inset-y-0 left-0 pl-4 flex items-center pointer-events-none text-zinc-500 group-focus-within:text-zinc-300 transition-colors">
                <Search className="w-4 h-4" />
              </div>
              <input
                type="text"
                placeholder="Search your Vidyagram batches..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full bg-[#101218] border border-white/[0.08] text-white text-sm rounded-2xl pl-11 pr-11 py-3.5 placeholder:text-zinc-500 focus:outline-none focus:border-white/25 focus:bg-[#141720] transition-colors"
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery('')}
                  className="absolute inset-y-0 right-0 pr-4 flex items-center text-zinc-500 hover:text-white"
                  aria-label="Clear search"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>

            <div className="flex items-center md:flex-wrap gap-2 overflow-x-auto hide-scroll pb-1 mb-5 w-full max-w-full">
              {categories.map((cat) => (
                <button
                  key={cat}
                  onClick={() => setSelectedCategory(cat)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
                    selectedCategory === cat
                      ? 'bg-white text-[#07080c] font-semibold'
                      : 'bg-[#101218] text-zinc-400 border border-white/[0.06] hover:text-white'
                  }`}
                >
                  {cat}
                </button>
              ))}
            </div>

            {loadingBatches ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5 w-full">
                {[1, 2, 3, 4].map((n) => (
                  <div
                    key={n}
                    className="h-80 w-full min-w-0 rounded-[20px] bg-[#0d0f15] border border-white/[0.06] skel"
                  />
                ))}
              </div>
            ) : batchesError ? (
              <div className="flex flex-col items-center justify-center py-16 text-center bg-[#0d0f15] rounded-[20px] border border-rose-500/25 p-6">
                <AlertCircle className="w-10 h-10 text-rose-400 mb-3" />
                <h3 className="text-base font-semibold text-white mb-2">Unable to Load Your Batches</h3>
                <p className="text-zinc-300 text-xs sm:text-sm max-w-lg mb-5 leading-relaxed">{batchesError}</p>
                <button
                  onClick={() => fetchAccountBatches(session)}
                  className="px-5 py-2.5 rounded-xl bg-white hover:bg-zinc-100 text-[#07080c] text-xs font-bold inline-flex items-center gap-2 transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Retry</span>
                </button>
              </div>
            ) : filteredBatches.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5 w-full">
                {filteredBatches.map((batch, index) => (
                  <BatchCard
                    key={batch.id}
                    batch={batch}
                    isEnrolled={enrolledIds.includes(String(batch.id))}
                    onToggleEnroll={handleToggleEnroll}
                    onOpenBatch={handleOpenBatch}
                    index={index}
                  />
                ))}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center py-20 text-center bg-[#0d0f15] rounded-[20px] border border-white/[0.07] p-6">
                <div className="w-14 h-14 rounded-full bg-white/5 flex items-center justify-center mb-4 text-zinc-500">
                  <BookOpen className="w-7 h-7" />
                </div>
                <h3 className="text-lg font-semibold text-white mb-2">No Batches Found</h3>
                <p className="text-zinc-400 text-xs sm:text-sm max-w-sm mb-4">
                  {currentTab === 'wishlist'
                    ? "You haven't saved any batches yet. Tap Save on any batch card to keep it here."
                    : searchQuery
                    ? `No batch matches "${searchQuery}". Try a different keyword.`
                    : 'No batches found for your Vidyagram account.'}
                </p>
                {currentTab === 'wishlist' && (
                  <button
                    onClick={() => setCurrentTab('new')}
                    className="px-5 py-2.5 rounded-xl bg-white text-[#07080c] text-xs font-bold transition-colors hover:bg-zinc-100"
                  >
                    Show All My Batches
                  </button>
                )}
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery('')}
                    className="text-xs text-zinc-300 font-semibold hover:underline"
                  >
                    Clear Search
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </main>

      {activeVideo && activeBatch && (
        <VideoPlayerModal
          key={`${activeBatch.id}_${activeVideo.item.id}`}
          courseId={activeBatch.id}
          videoId={activeVideo.item.id}
          userId={session.userId}
          sessionId={session.sessionId}
          videoTitle={activeVideo.item.Title || activeVideo.item.title}
          fallbackPdfUrl={activeVideo.item.pdf_link || activeVideo.item.class_pdfs?.[0]?.pdf_link}
          onClose={() => setActiveVideo(null)}
          onOpenPdf={(url, title) => setActivePdf({ url, title })}
          onNextVideo={handleNextVideo}
          onPrevVideo={handlePrevVideo}
          hasNext={hasNextVideo}
          hasPrev={hasPrevVideo}
          onSessionExpired={handleSessionExpired}
        />
      )}

      {activePdf && (
        <PdfViewerModal
          key={activePdf.url}
          pdfUrl={activePdf.url}
          pdfTitle={activePdf.title}
          batchId={activeBatch?.id}
          sessionId={session.sessionId}
          onClose={() => setActivePdf(null)}
          onSessionExpired={handleSessionExpired}
        />
      )}

      <TelegramModal
        isOpen={showTelegramModal}
        onClose={() => setShowTelegramModal(false)}
      />

      <AboutModal
        isOpen={showAboutModal}
        onClose={() => setShowAboutModal(false)}
      />

      <LoginModal
        isOpen={showLoginModal}
        onClose={() => setShowLoginModal(false)}
        session={session}
        enrolledCount={enrolledIds.length}
        onLoginSuccess={handleLoginSuccess}
        onSyncNow={handleSyncNow}
        onLogout={handleLogout}
      />

      <footer className="w-full border-t border-white/[0.06] bg-[#06070a] py-6 px-3 sm:px-6 lg:px-8 text-zinc-500 text-xs">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-4">
          <p>© {new Date().getFullYear()} L2R STUDY</p>
          <div className="flex flex-wrap items-center justify-center sm:justify-end gap-4 sm:gap-5">
            <button
              onClick={() => {
                setActiveBatch(null);
                setCurrentTab('new');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="hover:text-zinc-200 transition-colors"
            >
              My Batches
            </button>
            <button
              onClick={() => {
                setActiveBatch(null);
                setCurrentTab('wishlist');
                window.scrollTo({ top: 0, behavior: 'smooth' });
              }}
              className="hover:text-zinc-200 transition-colors"
            >
              Saved
            </button>
            <button
              onClick={() => setShowTelegramModal(true)}
              className="hover:text-zinc-200 transition-colors"
            >
              Telegram
            </button>
            <button
              onClick={() => setShowAboutModal(true)}
              className="hover:text-zinc-200 transition-colors"
            >
              About
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
