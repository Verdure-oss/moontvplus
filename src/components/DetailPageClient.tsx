'use client';

/* eslint-disable @typescript-eslint/no-explicit-any, no-console */

import {
  ArrowLeft,
  Calendar,
  Check,
  Clock,
  Gauge,
  Loader2,
  Play,
  Signal,
  Sparkles,
  Star,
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

const SPEED_TEST_CONCURRENCY = 4;
const SPEED_TEST_TIMEOUT_MS = 6000;

export function DetailPageClient() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const title = searchParams.get('title') || '';
  const year = searchParams.get('year') || '';
  const typeHint = searchParams.get('type') || '';

  const [loading, setLoading] = useState(true);
  const [meta, setMeta] = useState<TmdbMeta | null>(null);
  const [sources, setSources] = useState<SourceProbe[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<'speed' | 'quality' | 'default'>(
    'speed'
  );
  const abortRef = useRef<AbortController | null>(null);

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

  /** 不选源，走原有自动优选逻辑 */
  const openAuto = useCallback(() => {
    const params = new URLSearchParams({ title });
    if (year) params.set('year', year);
    if (typeHint) params.set('stype', typeHint);
    params.set('prefer', 'true');
    router.push(appendSpecialSourceParam(`/play?${params.toString()}`));
  }, [router, title, year, typeHint]);

  // 拉 TMDB 元信息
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
        if (!cancelled && data && !data.error) setMeta(data as TmdbMeta);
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
        const res = await fetch(
          `/api/search?q=${encodeURIComponent(title)}`,
          { signal: controller.signal }
        );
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

      // 严格匹配片名：只保留「完全相同」或「去掉副标题后完全相同」的结果，
      // 避免「狂飙」匹配到「狂飙的蜗牛」「GT赛车：极速狂飙」等同名不同片的条目。
      const norm = (s: string) =>
        String(s || '')
          .replace(/\s+/g, '')
          .replace(/[（(][^）)]*[）)]/g, '')
          .replace(/【[^】]*】/g, '')
          .replace(/[:：\-—_·]/g, '')
          .toLowerCase();
      // 去掉副标题：「狂飙之风起云涌」→「狂飙」只在主标题完全一致时才算
      const mainTitle = (s: string) => {
        const n = norm(s);
        // 用冒号/破折号切分后的第一段作为主标题
        return n.split(/[：:]/)[0];
      };
      const target = norm(title);
      const targetMain = mainTitle(title);

      let filtered = results.filter((r) => {
        const t = norm(r.title || '');
        if (!t) return false;
        // 完全一致
        if (t === target) return true;
        // 主标题一致（处理「狂飙 2023」「狂飙(国粤双语)」这类）
        if (targetMain.length >= 2 && mainTitle(r.title || '') === targetMain) {
          return true;
        }
        return false;
      });

      // 若严格匹配为空，退回「标题以片名开头」的宽松匹配
      if (filtered.length === 0) {
        filtered = results.filter((r) => {
          const t = norm(r.title || '');
          return t.startsWith(target) || target.startsWith(t);
        });
      }

      const pool = filtered.length > 0 ? filtered : results;

      // 同一个 source+id 去重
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

      // 优先测速前 N 个（按源权重排序），避免源太多时测速耗时过长。
      // 其余源仍会展示，状态保持 idle，用户可直接点击播放。
      const MAX_PROBE = 24;
      const ranked = [...probes].sort(
        (a, b) => (b.result.weight ?? 0) - (a.result.weight ?? 0)
      );
      const toProbe = ranked.slice(0, MAX_PROBE);

      setSources(probes);
      setLoading(false);

      // 并发测速（限流）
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

  /** 按模式排序 */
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
      // 可用的永远排前面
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

  return (
    <PageLayout activePath='/search'>
      <div className='mx-auto w-full max-w-7xl px-4 pb-24 pt-4 sm:px-6'>
        {/* 返回 */}
        <button
          onClick={() => router.back()}
          className='mb-4 flex items-center gap-1.5 text-sm text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100'
        >
          <ArrowLeft className='h-4 w-4' />
          返回
        </button>

        {/* 顶部：TMDB 元信息 */}
        <div className='relative mb-6 overflow-hidden rounded-2xl border border-gray-200/60 dark:border-gray-700/60'>
          {meta?.backdrop && (
            <div className='absolute inset-0'>
              <img
                src={processImageUrl(meta.backdrop)}
                alt=''
                className='h-full w-full object-cover opacity-25'
              />
              <div className='absolute inset-0 bg-gradient-to-t from-white via-white/70 to-transparent dark:from-black dark:via-black/70' />
            </div>
          )}
          <div className='relative flex flex-col gap-5 p-5 sm:flex-row sm:p-6'>
            <div className='flex-shrink-0'>
              {meta?.poster ? (
                <img
                  src={processImageUrl(meta.poster)}
                  alt={title}
                  className='h-[240px] w-[160px] rounded-xl object-cover shadow-lg'
                />
              ) : (
                <div className='h-[240px] w-[160px] animate-pulse rounded-xl bg-gray-200 dark:bg-gray-700' />
              )}
            </div>
            <div className='min-w-0 flex-1'>
              <h1 className='mb-2 text-2xl font-bold text-gray-900 dark:text-gray-100'>
                {meta?.title || title}
              </h1>
              <div className='mb-3 flex flex-wrap items-center gap-2 text-xs'>
                {meta?.rating && (
                  <span className='flex items-center gap-1 rounded bg-yellow-500/15 px-2 py-1 font-semibold text-yellow-600 dark:text-yellow-400'>
                    <Star className='h-3 w-3 fill-current' />
                    {meta.rating}
                  </span>
                )}
                {meta?.releaseDate && (
                  <span className='flex items-center gap-1 rounded bg-gray-500/10 px-2 py-1 text-gray-600 dark:text-gray-300'>
                    <Calendar className='h-3 w-3' />
                    {meta.releaseDate.slice(0, 4)}
                  </span>
                )}
                {(meta?.genres || []).slice(0, 3).map((g) => (
                  <span
                    key={g.id}
                    className='rounded bg-blue-500/10 px-2 py-1 text-blue-600 dark:text-blue-400'
                  >
                    {g.name}
                  </span>
                ))}
                {!meta && (
                  <span className='text-gray-400'>TMDB 信息加载中…</span>
                )}
              </div>
              {meta?.overview && (
                <p className='mb-4 line-clamp-4 text-sm leading-relaxed text-gray-600 dark:text-gray-300'>
                  {meta.overview}
                </p>
              )}
              <div className='flex flex-wrap gap-2'>
                <button
                  onClick={openAuto}
                  className='flex items-center gap-2 rounded-lg bg-green-600 px-4 py-2 text-sm font-semibold text-white transition hover:bg-green-700'
                >
                  <Sparkles className='h-4 w-4' />
                  自动选择最优源播放
                </button>
              </div>
            </div>
          </div>
        </div>

        {/* 源列表 */}
        <div className='mb-3 flex flex-wrap items-center justify-between gap-3'>
          <h2 className='flex items-center gap-2 text-lg font-bold text-gray-900 dark:text-gray-100'>
            <Play className='h-5 w-5' />
            播放源
            <span className='text-sm font-normal text-gray-500'>
              {doneCount}/{sources.length} 可用
              {testingCount > 0 && ` · ${testingCount} 测速中`}
            </span>
          </h2>
          <div className='flex items-center gap-1 rounded-lg bg-gray-500/10 p-1 text-xs'>
            {(
              [
                ['speed', '按速度', Zap],
                ['quality', '按画质', Signal],
                ['default', '默认', Gauge],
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

        {loading && (
          <div className='flex items-center justify-center gap-2 py-16 text-gray-500'>
            <Loader2 className='h-5 w-5 animate-spin' />
            正在搜索所有源…
          </div>
        )}

        {!loading && searchError && (
          <div className='rounded-xl border border-red-200 bg-red-50 py-12 text-center text-red-600 dark:border-red-800 dark:bg-red-900/20 dark:text-red-400'>
            {searchError}
          </div>
        )}

        {!loading && !searchError && (
          <div className='grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3'>
            {sortedSources.map((probe) => {
              const isError = probe.status === 'error';
              const isTesting = probe.status === 'testing';
              const isIdle = probe.status === 'idle';
              return (
                <button
                  key={probe.key}
                  disabled={isError}
                  onClick={() => openSource(probe)}
                  className={`group relative overflow-hidden rounded-xl border p-3 text-left transition ${
                    isError
                      ? 'cursor-not-allowed border-gray-200 bg-gray-50 opacity-60 dark:border-gray-700 dark:bg-gray-800/40'
                      : 'border-gray-200 bg-white hover:border-green-500 hover:shadow-md dark:border-gray-700 dark:bg-gray-800/60 dark:hover:border-green-500'
                  }`}
                >
                  <div className='mb-2 flex items-start justify-between gap-2'>
                    <div className='min-w-0 flex-1'>
                      <div className='truncate text-sm font-semibold text-gray-900 dark:text-gray-100'>
                        {probe.sourceName}
                      </div>
                      <div className='truncate text-xs text-gray-500'>
                        {(probe.result.episodes || []).length} 集
                        {probe.result.vod_remarks
                          ? ` · ${probe.result.vod_remarks}`
                          : ''}
                      </div>
                    </div>
                    {(isTesting || isIdle) && (
                      <Loader2 className='h-4 w-4 flex-shrink-0 animate-spin text-gray-400' />
                    )}
                    {probe.status === 'done' && (
                      <Check className='h-4 w-4 flex-shrink-0 text-green-600' />
                    )}
                    {isError && (
                      <span className='flex-shrink-0 rounded bg-red-500/10 px-1.5 py-0.5 text-[11px] text-red-600 dark:text-red-400'>
                        {probe.errorType === 'timeout' ? '超时' : '无法访问'}
                      </span>
                    )}
                  </div>

                  <div className='flex flex-wrap items-center gap-1.5 text-[11px]'>
                    {probe.quality && (
                      <span
                        className={`rounded px-1.5 py-0.5 font-medium ${qualityClass(probe.quality)}`}
                      >
                        {probe.quality}
                      </span>
                    )}
                    {probe.loadSpeed && (
                      <span className='flex items-center gap-0.5 rounded bg-gray-500/10 px-1.5 py-0.5 text-gray-600 dark:text-gray-300'>
                        <Zap className='h-2.5 w-2.5' />
                        {probe.loadSpeed}
                      </span>
                    )}
                    {typeof probe.pingTime === 'number' &&
                      probe.pingTime > 0 && (
                        <span className='flex items-center gap-0.5 rounded bg-gray-500/10 px-1.5 py-0.5 text-gray-600 dark:text-gray-300'>
                          <Clock className='h-2.5 w-2.5' />
                          {probe.pingTime}ms
                        </span>
                      )}
                    {probe.bitrate && (
                      <span className='rounded bg-gray-500/10 px-1.5 py-0.5 text-gray-600 dark:text-gray-300'>
                        {probe.bitrate}
                      </span>
                    )}
                  </div>

                  {!isError && (
                    <div className='mt-2 flex items-center gap-1 text-xs font-medium text-green-600 opacity-0 transition group-hover:opacity-100 dark:text-green-400'>
                      <Play className='h-3 w-3 fill-current' />
                      点击播放
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </PageLayout>
  );
}
