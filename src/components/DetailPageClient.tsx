'use client';

/* eslint-disable @typescript-eslint/no-explicit-any, no-console */

import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Info,
  Loader2,
  Play,
  Signal,
  Users,
  Zap,
} from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { appendSpecialSourceParam } from '@/lib/special-source.client';
import { SearchResult } from '@/lib/types';
import { getVideoResolutionFromM3u8, processImageUrl } from '@/lib/utils';

import PageLayout from '@/components/PageLayout';

/** 单个源经过测速后的状态 */
interface SourceProbe {
  key: string;
  source: string;
  sourceName: string;
  result: SearchResult;
  status: 'idle' | 'testing' | 'done' | 'error';
  quality?: string;
  loadSpeed?: string;
  pingTime?: number;
  bitrate?: string;
  errorType?: 'timeout' | 'unreachable';
}

interface TmdbMeta {
  tmdbId?: string;
  mediaType?: string;
  title?: string;
  backdrop?: string;
  poster?: string;
  overview?: string;
  rating?: string;
  releaseDate?: string;
  genres?: { id: number; name: string }[];
}

interface CastMember {
  id: number;
  name: string;
  character?: string;
  profile_path?: string | null;
}

interface EpisodeStill {
  file_path: string;
  aspect_ratio?: number;
  width?: number;
  height?: number;
}

const SPEED_TEST_CONCURRENCY = 4;
const SPEED_TEST_TIMEOUT_MS = 6000;
const MAX_PROBE = 24;
const MAX_EPISODE_STILLS = 12;

export function DetailPageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const title = searchParams.get('title') || '';
  const year = searchParams.get('year') || '';
  const typeHint = searchParams.get('type') || '';

  const [loading, setLoading] = useState(true);
  const [meta, setMeta] = useState<TmdbMeta | null>(null);
  const [cast, setCast] = useState<CastMember[]>([]);
  const [episodeStills, setEpisodeStills] = useState<Record<number, string>>({});
  const [sources, setSources] = useState<SourceProbe[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<'speed' | 'quality' | 'default'>(
    'speed'
  );
  const [showSourcePicker, setShowSourcePicker] = useState(false);
  const [showFullDesc, setShowFullDesc] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const castRowRef = useRef<HTMLDivElement | null>(null);
  const epRowRef = useRef<HTMLDivElement | null>(null);

  const isTV = (meta?.mediaType || typeHint) === 'tv';

  /** 打开某个源播放 */
  const openSource = useCallback(
    (probe: SourceProbe) => {
      const params = new URLSearchParams({
        source: probe.source,
        id: probe.result.id,
        title: probe.result.title || title,
      });
      if (probe.result.year) params.set('year', probe.result.year);
      if (probe.result.type_name) params.set('stype', probe.result.type_name);
      params.set('stitle', title);
      router.push(appendSpecialSourceParam(`/play?${params.toString()}`));
    },
    [router, title]
  );

  /** 播放：优先用当前选中源，否则走自动优选 */
  const handlePlay = useCallback(() => {
    const probe = sources.find(
      (s) => s.key === activeKey && s.status === 'done'
    );
    if (probe) {
      openSource(probe);
      return;
    }
    const params = new URLSearchParams({ title });
    if (year) params.set('year', year);
    if (typeHint) params.set('stype', typeHint);
    params.set('prefer', 'true');
    router.push(appendSpecialSourceParam(`/play?${params.toString()}`));
  }, [sources, activeKey, openSource, router, title, year, typeHint]);

  // 拉 TMDB 元信息（含演职员、剧集剧照）
  useEffect(() => {
    if (!title) return;
    let cancelled = false;
    (async () => {
      try {
        const mediaType = typeHint || 'movie';
        const res = await fetch(
          `/api/tmdb-details?title=${encodeURIComponent(title)}&type=${encodeURIComponent(mediaType)}`
        );
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled || !data || data.error) return;
        setMeta(data as TmdbMeta);

        const rawId = String(data.tmdbId || '');
        const idNum = rawId.includes(':') ? rawId.split(':')[1] : rawId;
        const mt = data.mediaType || mediaType;
        if (!idNum) return;

        // 演职员（不阻塞主流程）
        fetch(
          `/api/tmdb/credits?id=${encodeURIComponent(idNum)}&type=${encodeURIComponent(mt)}`
        )
          .then((r) => (r.ok ? r.json() : null))
          .then((cData) => {
            if (!cancelled && cData) setCast((cData.cast || []).slice(0, 20));
          })
          .catch((e) => console.error('[详情页] 演职员获取失败:', e));

        // 剧集剧照（仅 tv，并发受限）
        if (mt === 'tv') {
          const stills: Record<number, string> = {};
          await Promise.all(
            Array.from({ length: MAX_EPISODE_STILLS }, async (_, i) => {
              try {
                const eRes = await fetch(
                  `/api/tmdb/episode-images?id=${encodeURIComponent(idNum)}&season=1&episode=${i + 1}`
                );
                if (!eRes.ok) return;
                const eData = await eRes.json();
                const first: EpisodeStill | undefined = (eData.list || [])[0];
                if (first?.file_path) {
                  stills[i] = `https://image.tmdb.org/t/p/w300${first.file_path}`;
                }
              } catch {
                /* 单集失败忽略 */
              }
            })
          );
          if (!cancelled) setEpisodeStills(stills);
        }
      } catch (err) {
        console.error('[详情页] TMDB 元信息获取失败:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [title, typeHint]);

  // 搜索所有源 + 并发测速
  useEffect(() => {
    if (!title) {
      setSearchError('缺少影片标题');
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;

    (async () => {
      setLoading(true);
      setSearchError(null);
      let results: SearchResult[] = [];
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(title)}`, {
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`搜索失败 ${res.status}`);
        const data = await res.json();
        results = (data.results || []) as SearchResult[];
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        setSearchError(err?.message || '搜索失败');
        setLoading(false);
        return;
      }

      if (controller.signal.aborted) return;

      if (results.length === 0) {
        setSearchError('未找到匹配的播放源');
        setLoading(false);
        return;
      }

      // 严格匹配片名，避免「狂飙」匹配到「狂飙的蜗牛」等
      const norm = (s: string) =>
        String(s || '')
          .replace(/\s+/g, '')
          .replace(/[（(][^）)]*[）)]/g, '')
          .replace(/【[^】]*】/g, '')
          .replace(/[:：\-—_·]/g, '')
          .toLowerCase();
      const mainTitle = (s: string) => norm(s).split(/[：:]/)[0];
      const target = norm(title);
      const targetMain = mainTitle(title);

      let filtered = results.filter((r) => {
        const t = norm(r.title || '');
        if (!t) return false;
        if (t === target) return true;
        if (targetMain.length >= 2 && mainTitle(r.title || '') === targetMain) {
          return true;
        }
        return false;
      });

      if (filtered.length === 0) {
        filtered = results.filter((r) => {
          const t = norm(r.title || '');
          return t.startsWith(target) || target.startsWith(t);
        });
      }

      const pool = filtered.length > 0 ? filtered : results;

      const seen = new Set<string>();
      const probes: SourceProbe[] = [];
      for (const r of pool) {
        const key = `${r.source}+${r.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        probes.push({
          key,
          source: r.source,
          sourceName: r.source_name || r.source,
          result: r,
          status: 'idle',
        });
      }

      const ranked = [...probes].sort(
        (a, b) => (b.result.weight ?? 0) - (a.result.weight ?? 0)
      );
      const toProbe = ranked.slice(0, MAX_PROBE);

      setSources(probes);
      setLoading(false);

      let cursor = 0;
      const queue = toProbe;
      const workers = Array.from(
        { length: Math.min(SPEED_TEST_CONCURRENCY, queue.length) },
        async () => {
          while (cursor < queue.length) {
            if (controller.signal.aborted) return;
            const index = cursor++;
            const probe = queue[index];
            setSources((prev) =>
              prev.map((p) =>
                p.key === probe.key ? { ...p, status: 'testing' } : p
              )
            );

            const firstUrl = probe.result.episodes?.[0];
            if (!firstUrl) {
              setSources((prev) =>
                prev.map((p) =>
                  p.key === probe.key
                    ? { ...p, status: 'error', errorType: 'unreachable' }
                    : p
                )
              );
              continue;
            }

            try {
              const info = await getVideoResolutionFromM3u8(
                firstUrl,
                SPEED_TEST_TIMEOUT_MS,
                controller.signal
              );
              if (controller.signal.aborted) return;
              setSources((prev) =>
                prev.map((p) =>
                  p.key === probe.key
                    ? {
                        ...p,
                        status: 'done',
                        quality: info.quality,
                        loadSpeed: info.loadSpeed,
                        pingTime: info.pingTime,
                        bitrate: info.bitrate,
                      }
                    : p
                )
              );
            } catch (err: any) {
              if (controller.signal.aborted) return;
              const isTimeout =
                err?.name === 'AbortError' || /超时|timeout/i.test(String(err));
              setSources((prev) =>
                prev.map((p) =>
                  p.key === probe.key
                    ? {
                        ...p,
                        status: 'error',
                        errorType: isTimeout ? 'timeout' : 'unreachable',
                      }
                    : p
                )
              );
            }
          }
        }
      );
      await Promise.all(workers);
    })();

    return () => {
      controller.abort();
    };
  }, [title]);

  // 自动选中当前最优源（第一个测速完成的）
  useEffect(() => {
    if (activeKey) return;
    const best = sources.find((s) => s.status === 'done');
    if (best) setActiveKey(best.key);
  }, [sources, activeKey]);

  const sortedSources = useMemo(() => {
    const list = [...sources];
    const alive = (p: SourceProbe) => p.status === 'done';
    const qualityRank = (q?: string) => {
      if (!q) return 0;
      if (q.includes('4K')) return 4;
      if (q.includes('2K')) return 3;
      if (q.includes('1080')) return 2;
      if (q.includes('720')) return 1;
      return 0;
    };
    const speedKbps = (s?: string) => {
      if (!s) return 0;
      const m = s.match(/([\d.]+)\s*(MB|KB)/i);
      if (!m) return 0;
      const v = parseFloat(m[1]);
      return /MB/i.test(m[2]) ? v * 1024 : v;
    };

    list.sort((a, b) => {
      if (alive(a) !== alive(b)) return alive(a) ? -1 : 1;
      if (sortMode === 'quality') {
        const d = qualityRank(b.quality) - qualityRank(a.quality);
        if (d !== 0) return d;
      }
      if (sortMode === 'speed') {
        const d = speedKbps(b.loadSpeed) - speedKbps(a.loadSpeed);
        if (d !== 0) return d;
      }
      return 0;
    });
    return list;
  }, [sources, sortMode]);

  const activeProbe = sources.find((s) => s.key === activeKey) || null;
  const doneCount = sources.filter((s) => s.status === 'done').length;
  const testingCount = sources.filter(
    (s) => s.status === 'testing' || s.status === 'idle'
  ).length;

  const qualityClass = (q?: string) => {
    if (!q) return 'text-gray-500 bg-gray-500/10';
    if (q.includes('4K') || q.includes('2K'))
      return 'text-purple-600 dark:text-purple-400 bg-purple-500/10';
    if (q.includes('1080') || q.includes('720'))
      return 'text-green-600 dark:text-green-400 bg-green-500/10';
    return 'text-yellow-600 dark:text-yellow-400 bg-yellow-500/10';
  };

  /** 横向滚动一行 */
  const scrollRow = (
    ref: React.RefObject<HTMLDivElement | null>,
    dir: 'left' | 'right'
  ) => {
    const el = ref.current;
    if (!el) return;
    el.scrollBy({
      left: dir === 'left' ? -el.clientWidth * 0.8 : el.clientWidth * 0.8,
      behavior: 'smooth',
    });
  };

  const episodes = activeProbe?.result.episodes || [];
  const episodeTitles = activeProbe?.result.episodes_titles || [];

  return (
    <PageLayout activePath='/search'>
      <div className='relative min-h-screen w-full pb-20'>
        {/* ===== 沉浸式大图背景 ===== */}
        <div className='relative h-[440px] w-full overflow-hidden sm:h-[560px]'>
          {meta?.backdrop ? (
            <img
              src={processImageUrl(meta.backdrop)}
              alt=''
              className='absolute inset-0 h-full w-full object-cover'
            />
          ) : (
            <div className='absolute inset-0 bg-gradient-to-br from-slate-600 to-slate-900' />
          )}
          {/* 上下渐变，让文字可读、底部融进页面背景 */}
          <div className='absolute inset-0 bg-gradient-to-b from-black/50 via-black/10 to-transparent' />
          <div className='absolute inset-x-0 bottom-0 h-2/3 bg-gradient-to-t from-white via-white/75 to-transparent dark:from-black dark:via-black/75' />

          <button
            onClick={() => router.back()}
            className='absolute left-4 top-4 z-20 flex h-10 w-10 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur transition hover:bg-black/65'
            aria-label='返回'
          >
            <ArrowLeft className='h-5 w-5' />
          </button>
        </div>

        {/* ===== 标题 / 播放按钮 / 操作组（上浮覆盖在大图上） ===== */}
        <div className='relative z-10 -mt-[240px] px-4 sm:-mt-[300px] sm:px-8'>
          <div className='mx-auto max-w-3xl text-center'>
            <h1 className='mb-2 text-3xl font-bold text-gray-900 drop-shadow-md sm:text-4xl dark:text-white'>
              {meta?.title || title}
            </h1>

            <div className='mb-5 flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-sm text-gray-700 dark:text-gray-200'>
              {meta?.rating && (
                <span className='rounded bg-yellow-500/90 px-2 py-0.5 font-semibold text-black'>
                  {meta.rating}
                </span>
              )}
              {meta?.releaseDate && <span>{meta.releaseDate.slice(0, 4)}</span>}
              {(meta?.genres || []).map((g) => (
                <span key={g.id} className='opacity-80'>
                  {g.name}
                </span>
              ))}
            </div>

            {/* 大播放按钮 */}
            <button
              onClick={handlePlay}
              className='mx-auto mb-5 flex w-full max-w-lg items-center justify-center gap-3 rounded-2xl bg-[#0b63d6] px-8 py-4 text-lg font-semibold text-white shadow-xl transition hover:bg-[#0a55ba] active:scale-[0.99]'
            >
              <Play className='h-6 w-6 fill-current' />
              立即播放
              {activeProbe && (
                <span className='text-sm font-normal opacity-85'>
                  {activeProbe.sourceName}
                  {activeProbe.quality ? ` · ${activeProbe.quality}` : ''}
                </span>
              )}
            </button>

            {/* 圆形操作组 */}
            <div className='flex items-center justify-center gap-3'>
              <button
                onClick={() => setShowSourcePicker(true)}
                className='flex h-12 w-12 items-center justify-center rounded-full bg-white/85 text-gray-700 shadow-lg backdrop-blur transition hover:bg-white dark:bg-gray-800/85 dark:text-gray-200'
                title='选择播放源'
              >
                <Signal className='h-5 w-5' />
              </button>
              <button
                onClick={() => setShowFullDesc((v) => !v)}
                className='flex h-12 w-12 items-center justify-center rounded-full bg-white/85 text-gray-700 shadow-lg backdrop-blur transition hover:bg-white dark:bg-gray-800/85 dark:text-gray-200'
                title='影片简介'
              >
                <Info className='h-5 w-5' />
              </button>
              <button
                onClick={() => setShowSourcePicker(true)}
                className='flex h-12 items-center gap-2 rounded-full bg-white/85 px-4 text-sm font-medium text-gray-700 shadow-lg backdrop-blur transition hover:bg-white dark:bg-gray-800/85 dark:text-gray-200'
                title='播放源状态'
              >
                {testingCount > 0 ? (
                  <Loader2 className='h-4 w-4 animate-spin' />
                ) : (
                  <Check className='h-4 w-4 text-green-600' />
                )}
                {doneCount}/{sources.length} 源
              </button>
            </div>

            {/* 简介 */}
            {meta?.overview && (
              <p
                className={`mx-auto mt-5 max-w-3xl cursor-pointer text-left text-sm leading-relaxed text-gray-600 dark:text-gray-300 ${
                  showFullDesc ? '' : 'line-clamp-2'
                }`}
                onClick={() => setShowFullDesc((v) => !v)}
              >
                {meta.overview}
              </p>
            )}
          </div>
        </div>

        {/* ===== 选集（横向滚动，带剧照） ===== */}
        <div className='mx-auto mt-10 max-w-7xl px-4 sm:px-8'>
          <div className='mb-3 flex items-center justify-between'>
            <h2 className='text-lg font-bold text-gray-900 dark:text-gray-100'>
              {isTV ? '选集' : '剧集'}
              <span className='ml-2 text-sm font-normal text-gray-500'>
                共 {episodes.length} 集
              </span>
            </h2>
            <div className='flex items-center gap-2'>
              {activeProbe && (
                <span className='rounded bg-gray-500/10 px-2 py-1 text-xs text-gray-600 dark:text-gray-300'>
                  {activeProbe.sourceName}
                </span>
              )}
              <button
                onClick={() => scrollRow(epRowRef, 'left')}
                className='flex h-8 w-8 items-center justify-center rounded-full bg-gray-500/10 hover:bg-gray-500/20'
                aria-label='向左'
              >
                <ChevronLeft className='h-4 w-4' />
              </button>
              <button
                onClick={() => scrollRow(epRowRef, 'right')}
                className='flex h-8 w-8 items-center justify-center rounded-full bg-gray-500/10 hover:bg-gray-500/20'
                aria-label='向右'
              >
                <ChevronRight className='h-4 w-4' />
              </button>
            </div>
          </div>

          {loading ? (
            <div className='flex items-center justify-center gap-2 py-10 text-gray-500'>
              <Loader2 className='h-5 w-5 animate-spin' />
              正在搜索所有源…
            </div>
          ) : searchError ? (
            <div className='rounded-xl border border-red-200 bg-red-50 py-10 text-center text-red-600 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400'>
              {searchError}
            </div>
          ) : episodes.length === 0 ? (
            <div className='py-8 text-sm text-gray-500'>该源暂无剧集信息</div>
          ) : (
            <div
              ref={epRowRef}
              className='flex gap-3 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
            >
              {episodes.map((_, i) => {
                const still = episodeStills[i];
                return (
                  <button
                    key={i}
                    onClick={handlePlay}
                    className='group relative h-[110px] w-[196px] flex-shrink-0 overflow-hidden rounded-lg bg-gray-200 text-left transition hover:ring-2 hover:ring-green-500 dark:bg-gray-700'
                  >
                    {still ? (
                      <img
                        src={still}
                        alt={`第${i + 1}集`}
                        className='h-full w-full object-cover'
                        loading='lazy'
                      />
                    ) : (
                      <div className='flex h-full w-full items-center justify-center bg-gradient-to-br from-slate-600 to-slate-800'>
                        <Play className='h-6 w-6 text-white/35' />
                      </div>
                    )}
                    <div className='absolute left-1.5 top-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-white'>
                      第 {i + 1} 集
                    </div>
                    <div className='absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 to-transparent px-2 pb-1 pt-4'>
                      <span className='line-clamp-1 text-[11px] text-white/90'>
                        {episodeTitles[i] || `第${i + 1}集`}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* ===== 演职员（横向滚动） ===== */}
        {cast.length > 0 && (
          <div className='mx-auto mt-10 max-w-7xl px-4 pb-10 sm:px-8'>
            <div className='mb-3 flex items-center justify-between'>
              <h2 className='flex items-center gap-2 text-lg font-bold text-gray-900 dark:text-gray-100'>
                <Users className='h-5 w-5' />
                演职员
              </h2>
              <div className='flex items-center gap-2'>
                <button
                  onClick={() => scrollRow(castRowRef, 'left')}
                  className='flex h-8 w-8 items-center justify-center rounded-full bg-gray-500/10 hover:bg-gray-500/20'
                  aria-label='向左'
                >
                  <ChevronLeft className='h-4 w-4' />
                </button>
                <button
                  onClick={() => scrollRow(castRowRef, 'right')}
                  className='flex h-8 w-8 items-center justify-center rounded-full bg-gray-500/10 hover:bg-gray-500/20'
                  aria-label='向右'
                >
                  <ChevronRight className='h-4 w-4' />
                </button>
              </div>
            </div>
            <div
              ref={castRowRef}
              className='flex gap-4 overflow-x-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden'
            >
              {cast.map((p) => (
                <div key={p.id} className='w-[96px] flex-shrink-0 text-center'>
                  <div className='mb-2 h-[128px] w-[96px] overflow-hidden rounded-lg bg-gray-200 dark:bg-gray-700'>
                    {p.profile_path ? (
                      <img
                        src={`https://image.tmdb.org/t/p/w185${p.profile_path}`}
                        alt={p.name}
                        className='h-full w-full object-cover'
                        loading='lazy'
                      />
                    ) : (
                      <div className='flex h-full w-full items-center justify-center text-gray-400'>
                        <Users className='h-8 w-8' />
                      </div>
                    )}
                  </div>
                  <div className='line-clamp-1 text-xs font-medium text-gray-900 dark:text-gray-100'>
                    {p.name}
                  </div>
                  {p.character && (
                    <div className='line-clamp-1 text-[11px] text-gray-500'>
                      {p.character}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* ===== 播放源选择弹窗 ===== */}
        {showSourcePicker && (
          <div
            className='fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm'
            onClick={() => setShowSourcePicker(false)}
          >
            <div
              className='max-h-[82vh] w-full max-w-3xl overflow-hidden rounded-2xl bg-white shadow-2xl dark:bg-gray-900'
              onClick={(e) => e.stopPropagation()}
            >
              <div className='flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 p-4 dark:border-gray-700'>
                <div>
                  <h3 className='text-base font-bold text-gray-900 dark:text-gray-100'>
                    选择播放源
                  </h3>
                  <p className='mt-0.5 text-xs text-gray-500'>
                    {doneCount}/{sources.length} 可用
                    {testingCount > 0 && ` · ${testingCount} 测速中`}
                  </p>
                </div>
                <div className='flex items-center gap-1 rounded-lg bg-gray-500/10 p-1 text-xs'>
                  {(
                    [
                      ['speed', '速度快', Zap],
                      ['quality', '画质高', Signal],
                      ['default', '默认', Clock],
                    ] as const
                  ).map(([mode, label, Icon]) => (
                    <button
                      key={mode}
                      onClick={() => setSortMode(mode)}
                      className={`flex items-center gap-1 rounded px-2 py-1 transition ${
                        sortMode === mode
                          ? 'bg-white font-semibold text-gray-900 shadow-sm dark:bg-gray-700 dark:text-gray-100'
                          : 'text-gray-600 hover:text-gray-900 dark:text-gray-400'
                      }`}
                    >
                      <Icon className='h-3 w-3' />
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className='max-h-[58vh] overflow-y-auto p-4'>
                <div className='grid grid-cols-1 gap-2 sm:grid-cols-2'>
                  {sortedSources.map((probe) => {
                    const isError = probe.status === 'error';
                    const isTesting =
                      probe.status === 'testing' || probe.status === 'idle';
                    const isActive = probe.key === activeKey;
                    return (
                      <button
                        key={probe.key}
                        disabled={isError}
                        onClick={() => {
                          setActiveKey(probe.key);
                          setShowSourcePicker(false);
                          openSource(probe);
                        }}
                        className={`relative rounded-lg border p-3 text-left transition ${
                          isError
                            ? 'cursor-not-allowed border-gray-200 bg-gray-50 opacity-60 dark:border-gray-700 dark:bg-gray-800/40'
                            : isActive
                              ? 'border-green-500 bg-green-50 dark:border-green-500 dark:bg-green-900/20'
                              : 'border-gray-200 bg-white hover:border-green-400 dark:border-gray-700 dark:bg-gray-800/60'
                        }`}
                      >
                        <div className='mb-1.5 flex items-center justify-between gap-2'>
                          <span className='truncate text-sm font-semibold text-gray-900 dark:text-gray-100'>
                            {probe.sourceName}
                          </span>
                          {isTesting && (
                            <Loader2 className='h-3.5 w-3.5 animate-spin text-gray-400' />
                          )}
                          {probe.status === 'done' && (
                            <Check className='h-3.5 w-3.5 text-green-600' />
                          )}
                          {isError && (
                            <span className='rounded bg-red-500/10 px-1.5 py-0.5 text-[11px] text-red-600 dark:text-red-400'>
                              {probe.errorType === 'timeout'
                                ? '超时'
                                : '无法访问'}
                            </span>
                          )}
                        </div>
                        <div className='flex flex-wrap items-center gap-1 text-[11px]'>
                          {probe.quality && (
                            <span
                              className={`rounded px-1.5 py-0.5 font-medium ${qualityClass(probe.quality)}`}
                            >
                              {probe.quality}
                            </span>
                          )}
                          {probe.loadSpeed && (
                            <span className='rounded bg-gray-500/10 px-1.5 py-0.5 text-gray-600 dark:text-gray-300'>
                              {probe.loadSpeed}
                            </span>
                          )}
                          {typeof probe.pingTime === 'number' &&
                            probe.pingTime > 0 && (
                              <span className='rounded bg-gray-500/10 px-1.5 py-0.5 text-gray-600 dark:text-gray-300'>
                                {probe.pingTime}ms
                              </span>
                            )}
                          <span className='text-gray-500'>
                            {(probe.result.episodes || []).length} 集
                          </span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className='border-t border-gray-200 p-3 dark:border-gray-700'>
                <button
                  onClick={() => setShowSourcePicker(false)}
                  className='w-full rounded-lg bg-gray-100 py-2 text-sm font-medium text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200'
                >
                  取消
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </PageLayout>
  );
}
