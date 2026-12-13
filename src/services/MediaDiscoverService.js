'use strict';

const pLimit = require('p-limit');
const ConfigService = require('./ConfigService');
const { TMDBService } = require('./tmdb');
const { DoubanDiscoverService } = require('./DoubanDiscoverService');
const { CacheManager } = require('./CacheManager');
const logger = require('../utils/logger');

const VALID_LISTS = new Set([
    'douban_tv_domestic',
    'douban_tv_chinese_weekly',
    'douban_variety',
    'douban_animation',
    'douban_movie_hot',
    'douban_movie_weekly',
    'trending_day',
    'trending_week',
    'on_the_air',
    'top_rated_movie',
    'upcoming_movie',
    'discover',
]);

const VALID_DISCOVER_TYPES = new Set(['cn_tv', 'tv', 'movie', 'guoman', 'anime', 'variety', 'doc']);
const AMERICAS_SHIFT_COUNTRIES = new Set(['US', 'CA', 'MX', 'BR']);

const TTL_FEED_SEC = 1800;      // 30 分钟
const TTL_DETAIL_SEC = 21600;   // 6 小时
const TTL_LOCAL_SEC = 60;       // 60 秒

const STATE_PRIORITY = {
    none: 0,
    completed: 1,
    tracking: 2,
    error: 3,
};

class DiscoverError extends Error {
    constructor(code, message, statusCode = 400) {
        super(message);
        this.name = 'DiscoverError';
        this.code = code;
        this.statusCode = statusCode;
    }
}

// 共享发现缓存实例（与 tmdb.cache 隔离，支持跨路由主动清理本地任务索引）
const sharedDiscoverCache = new CacheManager(600, { maxSize: 500 });

function invalidateDiscoverLocalCache() {
    sharedDiscoverCache.clearPrefix('discover:local');
}

/**
 * 纯函数日期工具（统一以东八区 Asia/Shanghai YYYY-MM-DD 运算，避免宿主时区偏移）
 */
function getShanghaiTodayStr(nowMs = Date.now()) {
    const d = new Date(nowMs + 8 * 3600 * 1000);
    return d.toISOString().slice(0, 10);
}

function parseYmdToUtcDate(ymd) {
    const m = String(ymd || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return null;
    const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (Number.isNaN(dt.getTime())) return null;
    // 防止 2026-02-31 自动进位伪合法
    if (dt.toISOString().slice(0, 10) !== `${m[1]}-${m[2]}-${m[3]}`) return null;
    return dt;
}

function addDaysYmd(ymd, deltaDays) {
    const dt = parseYmdToUtcDate(ymd);
    if (!dt) return '';
    dt.setUTCDate(dt.getUTCDate() + deltaDays);
    return dt.toISOString().slice(0, 10);
}

function getWeekBounds(anchorYmd) {
    const dt = parseYmdToUtcDate(anchorYmd);
    if (!dt) return null;
    const dow = dt.getUTCDay(); // 0=周日, 1=周一 ... 6=周六
    const offsetToMonday = dow === 0 ? -6 : (1 - dow);
    const weekStart = addDaysYmd(anchorYmd, offsetToMonday);
    const weekEnd = addDaysYmd(weekStart, 6);
    const dates = [];
    for (let i = 0; i < 7; i += 1) {
        dates.push(addDaysYmd(weekStart, i));
    }
    return { weekStart, weekEnd, dates };
}

function shanghaiDayStartMs(ymd) {
    const dt = parseYmdToUtcDate(ymd);
    if (!dt) return 0;
    // UTC 00:00 减去 8 小时即为东八区当日 00:00:00 的真实时间戳
    return dt.getTime() - 8 * 3600 * 1000;
}

function resolveSingleTaskState(task) {
    if (!task) return 'none';
    if (task.status === 'completed') return 'completed';
    if (task.status === 'failed' || (task.lastError && String(task.lastError).trim().length > 0)) {
        return 'error';
    }
    return 'tracking';
}

class MediaDiscoverService {
    constructor(options = {}) {
        this.tmdbService = options.tmdbService || new TMDBService();
        this.doubanService = options.doubanService || new DoubanDiscoverService();
        this.taskRepo = options.taskRepo || null;
        this.cache = options.cache || sharedDiscoverCache;
        this.limit = options.limit || pLimit(4);
        this.nowFn = options.nowFn || (() => Date.now());
    }

    _ensureTmdbConfigured() {
        const cfgKey = ConfigService.getConfigValue('tmdb.tmdbApiKey');
        const svcKey = this.tmdbService?.credential || this.tmdbService?.apiKey || '';
        const cred = String(cfgKey !== undefined && cfgKey !== null && cfgKey !== '' ? cfgKey : svcKey).trim();
        if (!cred) {
            throw new DiscoverError(
                'TMDB_NOT_CONFIGURED',
                '尚未配置 TMDB API Key，请先前往「系统设置 → 刮削与整理」填写 TMDB 密钥',
                400
            );
        }
    }

    _wrapTmdbCall(fn) {
        return fn().catch((err) => {
            if (err instanceof DiscoverError) throw err;
            if (err?.response?.statusCode === 401) {
                throw new DiscoverError('TMDB_NOT_CONFIGURED', 'TMDB API Key 无效或未授权，请检查系统设置', 400);
            }
            if (err?.response?.statusCode === 404) {
                throw new DiscoverError('INVALID_PARAMS', '请求的 TMDB 影视条目不存在 (404)', 404);
            }
            throw new DiscoverError(
                'TMDB_UNREACHABLE',
                `连接 TMDB 服务失败：${err?.message || '网络异常，请检查代理配置'}`,
                502
            );
        });
    }

    /**
     * 构建本地任务索引：Map<"tv:1234"|"movie:1234", { state, taskIds }>
     */
    async buildLocalIndex() {
        return this.cache.wrap('discover:local:index', TTL_LOCAL_SEC, async () => {
            const byKey = new Map();
            const byTitle = new Map();
            let rawTasks = [];
            if (this.taskRepo && typeof this.taskRepo.find === 'function') {
                try {
                    rawTasks = (await this.taskRepo.find()) || [];
                } catch (err) {
                    logger.warn(`[MediaDiscover] 读取本地任务列表失败: ${err.message}`);
                    rawTasks = [];
                }
            }

            const visibleTasks = rawTasks.filter((t) => t && !t.enableSystemProxy);
            for (const task of visibleTasks) {
                const mediaType = task.videoType === 'movie' ? 'movie' : 'tv';
                const taskState = resolveSingleTaskState(task);
                const titleClean = String(task.resourceName || '').trim();
                if (titleClean) {
                    const titleKey = `${mediaType}:${titleClean}`;
                    const prevT = byTitle.get(titleKey);
                    if (!prevT) {
                        byTitle.set(titleKey, {
                            state: taskState,
                            taskIds: task.id !== undefined && task.id !== null ? [Number(task.id)] : [],
                        });
                    } else {
                        if (task.id !== undefined && task.id !== null && !prevT.taskIds.includes(Number(task.id))) {
                            prevT.taskIds.push(Number(task.id));
                        }
                        if ((STATE_PRIORITY[taskState] || 0) > (STATE_PRIORITY[prevT.state] || 0)) {
                            prevT.state = taskState;
                        }
                    }
                }

                const tmdbId = task.tmdbId ? String(task.tmdbId).trim() : '';
                if (!tmdbId) continue;

                const key = `${mediaType}:${tmdbId}`;

                const existing = byKey.get(key);
                if (!existing) {
                    byKey.set(key, {
                        state: taskState,
                        taskIds: task.id !== undefined && task.id !== null ? [Number(task.id)] : [],
                    });
                } else {
                    if (task.id !== undefined && task.id !== null) {
                        const numId = Number(task.id);
                        if (!existing.taskIds.includes(numId)) {
                            existing.taskIds.push(numId);
                        }
                    }
                    if ((STATE_PRIORITY[taskState] || 0) > (STATE_PRIORITY[existing.state] || 0)) {
                        existing.state = taskState;
                    }
                }
            }

            return { byKey, byTitle, visibleTasks };
        });
    }

    _attachLocalState(item, localIdx) {
        const byKey = localIdx?.byKey || localIdx;
        const byTitle = localIdx?.byTitle;
        const rawId = String(item.tmdbId || '').trim();
        let hit = !rawId.startsWith('douban:') ? byKey.get(`${item.mediaType}:${rawId}`) : undefined;
        if (!hit && byTitle && item.title) {
            hit = byTitle.get(`${item.mediaType}:${String(item.title).trim()}`);
        }
        return {
            ...item,
            local: hit
                ? { state: hit.state, taskIds: [...hit.taskIds] }
                : { state: 'none', taskIds: [] },
        };
    }

    /**
     * Tab 1：获取榜单（豆瓣国内渠道 / TMDB 官方榜）或自定义探索流并合并本地状态
     */
    async getFeed(query = {}) {
        const list = String(query.list || 'douban_tv_domestic').trim();
        if (!VALID_LISTS.has(list)) {
            throw new DiscoverError('INVALID_PARAMS', `不支持的榜单类型: ${list}`, 400);
        }

        const page = Math.min(Math.max(Math.trunc(Number(query.page) || 1), 1), 20);
        const isDouban = DoubanDiscoverService.isDoubanList(list);

        if (isDouban) {
            const cacheKey = `discover:douban:${list}:${page}`;
            const [rawFeed, localIdx] = await Promise.all([
                this.cache.wrap(cacheKey, TTL_FEED_SEC, async () => {
                    try {
                        return await this.doubanService.fetchCollection(list, page);
                    } catch (err) {
                        throw new DiscoverError(
                            'TMDB_UNREACHABLE',
                            `获取豆瓣榜单失败：${err?.message || '网络请求异常'}`,
                            502
                        );
                    }
                }),
                this.buildLocalIndex(),
            ]);
            const items = (rawFeed?.items || []).map((item) => this._attachLocalState(item, localIdx));
            return {
                items,
                page: rawFeed?.page || page,
                totalPages: rawFeed?.totalPages || 1,
            };
        }

        let type = 'tv';
        let filters = {};
        let cacheKey = `discover:feed:${list}:${page}`;

        if (list === 'discover') {
            type = String(query.type || 'tv').trim();
            if (!VALID_DISCOVER_TYPES.has(type)) {
                throw new DiscoverError('INVALID_PARAMS', `不支持的筛选类型: ${type}`, 400);
            }
            filters = {
                genre: String(query.genre || '').trim(),
                network: String(query.network || '').trim(),
                region: String(query.region || '').trim(),
                year: String(query.year || '').trim(),
                minRating: query.minRating !== undefined && query.minRating !== '' ? Number(query.minRating) : 0,
                sort: String(query.sort || 'popular').trim(),
            };
            const filterSig = `${filters.genre}|${filters.network}|${filters.region}|${filters.year}|${filters.minRating || 0}|${filters.sort}`;
            cacheKey = `discover:disc:${type}:${filterSig}:${page}`;
        }

        this._ensureTmdbConfigured();

        const [rawFeed, localIdx] = await Promise.all([
            this.cache.wrap(cacheKey, TTL_FEED_SEC, () => this._wrapTmdbCall(async () => {
                switch (list) {
                    case 'trending_day':
                        return this.tmdbService.getTrending('day', page);
                    case 'trending_week':
                        return this.tmdbService.getTrending('week', page);
                    case 'on_the_air':
                        return this.tmdbService.getOnTheAir(page);
                    case 'top_rated_movie':
                        return this.tmdbService.getTopRatedMovies(page);
                    case 'upcoming_movie':
                        return this.tmdbService.getUpcomingMovies(page);
                    case 'discover':
                        return this.tmdbService.discoverMedia(type, filters, page);
                    default:
                        return { items: [], page: 1, totalPages: 1 };
                }
            })),
            this.buildLocalIndex(),
        ]);

        const items = (rawFeed?.items || []).map((item) => this._attachLocalState(item, localIdx));
        return {
            items,
            page: rawFeed?.page || page,
            totalPages: rawFeed?.totalPages || 1,
        };
    }

    /**
     * 详情抽屉：获取单部剧集/电影详情、分季概览与盘搜候选关键词
     * 支持传入 douban:<id>（自动通过标题+年份联动匹配真实 TMDB 条目；未匹配或未配 TMDB 时优雅降级为豆瓣元数据）
     */
    async getDetail(mediaType, tmdbId, extraQuery = {}) {
        const cleanType = String(mediaType || '').trim();
        let cleanId = String(tmdbId || '').trim();
        const isDoubanSeed = cleanId.startsWith('douban:');

        if ((cleanType !== 'tv' && cleanType !== 'movie') || (!isDoubanSeed && !/^\d+$/.test(cleanId))) {
            throw new DiscoverError('INVALID_PARAMS', '媒体类型或 ID 参数不合法', 400);
        }

        const seedTitle = String(extraQuery.title || '').trim();
        const seedYear = String(extraQuery.year || '').trim();

        if (isDoubanSeed) {
            let hasTmdb = true;
            try {
                this._ensureTmdbConfigured();
            } catch (_) {
                hasTmdb = false;
            }

            if (hasTmdb && seedTitle) {
                const mapKey = `discover:db2tmdb:${cleanType}:${cleanId}`;
                const resolvedTmdbId = await this.cache.wrap(mapKey, TTL_DETAIL_SEC, async () => {
                    try {
                        const candidates = await this.tmdbService.searchCandidates(seedTitle, seedYear, cleanType);
                        if (Array.isArray(candidates) && candidates.length > 0 && candidates[0]?.id) {
                            return String(candidates[0].id);
                        }
                    } catch (err) {
                        logger.debug(`[MediaDiscover] 豆瓣条目《${seedTitle}》匹配 TMDB 失败: ${err.message}`);
                    }
                    return '';
                });

                if (resolvedTmdbId && /^\d+$/.test(resolvedTmdbId)) {
                    cleanId = resolvedTmdbId;
                }
            }

            // 未能匹配到 TMDB ID（例如全新待播国产剧或未配 TMDB）时优雅降级返回豆瓣基础详情
            if (cleanId.startsWith('douban:')) {
                const localIdx = await this.buildLocalIndex();
                const fallbackItem = this._attachLocalState(
                    {
                        tmdbId: '',
                        mediaType: cleanType,
                        title: seedTitle || cleanId,
                        originalTitle: '',
                        year: seedYear,
                        overview: String(extraQuery.overview || '').trim(),
                        rating: Number(extraQuery.rating) || 0,
                        voteCount: 0,
                        posterPath: String(extraQuery.posterPath || '').trim(),
                        backdropPath: '',
                        genreIds: [],
                        originCountry: ['CN'],
                    },
                    localIdx
                );
                const kws = seedTitle ? (seedYear ? [seedTitle, `${seedTitle} ${seedYear}`] : [seedTitle]) : [];
                return {
                    item: fallbackItem,
                    status: '',
                    numberOfSeasons: 0,
                    numberOfEpisodes: 0,
                    runtime: 0,
                    genres: [],
                    seasons: [],
                    nextEpisode: null,
                    searchKeywords: kws,
                };
            }
        }

        this._ensureTmdbConfigured();

        const cacheKey = `discover:detail:${cleanType}:${cleanId}`;
        const [rawDetail, localIdx] = await Promise.all([
            this.cache.wrap(cacheKey, TTL_DETAIL_SEC, () =>
                this._wrapTmdbCall(() => this.tmdbService._request(`/${cleanType}/${cleanId}`, {}))
            ),
            this.buildLocalIndex(),
        ]);

        const normalized = this.tmdbService._normalizeDiscoverItem(rawDetail, cleanType);
        // 若 TMDB 缺失中文简介/海报但豆瓣种子带有简介/海报，自动互补保留
        if (!normalized.overview && extraQuery.overview) {
            normalized.overview = String(extraQuery.overview).trim();
        }
        if (!normalized.posterPath && extraQuery.posterPath) {
            normalized.posterPath = String(extraQuery.posterPath).trim();
        }
        const item = this._attachLocalState(normalized, localIdx);

        const seasons = cleanType === 'tv' && Array.isArray(rawDetail?.seasons)
            ? rawDetail.seasons
                .filter((s) => s && Number(s.season_number) >= 1)
                .map((s) => ({
                    seasonNumber: Number(s.season_number),
                    name: s.name || `第 ${s.season_number} 季`,
                    episodeCount: Number(s.episode_count) || 0,
                    airDate: s.air_date || '',
                }))
                .sort((a, b) => a.seasonNumber - b.seasonNumber)
            : [];

        const nextEpRaw = cleanType === 'tv' ? rawDetail?.next_episode_to_air : null;
        const nextEpisode = nextEpRaw && nextEpRaw.season_number && nextEpRaw.episode_number
            ? {
                season: Number(nextEpRaw.season_number),
                episode: Number(nextEpRaw.episode_number),
                name: nextEpRaw.name || '',
                airDate: nextEpRaw.air_date || '',
            }
            : null;

        const keywordSet = new Set();
        if (item.title) {
            keywordSet.add(item.title);
            if (item.year) {
                keywordSet.add(`${item.title} ${item.year}`);
            }
        }
        if (item.originalTitle && item.originalTitle !== item.title) {
            keywordSet.add(item.originalTitle);
        }

        return {
            item,
            status: rawDetail?.status || '',
            numberOfSeasons: cleanType === 'tv' ? (Number(rawDetail?.number_of_seasons) || seasons.length) : 0,
            numberOfEpisodes: cleanType === 'tv' ? (Number(rawDetail?.number_of_episodes) || 0) : 1,
            runtime: cleanType === 'movie' ? (Number(rawDetail?.runtime) || 0) : 0,
            genres: Array.isArray(rawDetail?.genres) ? rawDetail.genres.map((g) => g.name).filter(Boolean) : [],
            seasons,
            nextEpisode,
            searchKeywords: Array.from(keywordSet),
        };
    }

    /**
     * Tab 2：我的追更日历
     */
    async getCalendar(options = {}) {
        const todayStr = getShanghaiTodayStr(this.nowFn());
        const anchorStr = options.week ? String(options.week).trim() : todayStr;
        const bounds = getWeekBounds(anchorStr);
        if (!bounds) {
            throw new DiscoverError('INVALID_PARAMS', `无效的周日期参数: ${anchorStr}（需为 YYYY-MM-DD）`, 400);
        }

        this._ensureTmdbConfigured();

        if (String(options.refresh) === '1' || options.refresh === true) {
            this.cache.clearPrefix('discover:tv:');
            this.cache.clearPrefix('discover:season:');
            this.cache.clearPrefix('discover:local');
        }

        const { visibleTasks } = await this.buildLocalIndex();

        let noTmdb = 0;
        let movie = 0;
        const tvGroups = new Map();

        for (const task of visibleTasks) {
            if (task.status === 'completed') continue;

            const tmdbId = task.tmdbId ? String(task.tmdbId).trim() : '';
            if (!tmdbId) {
                noTmdb += 1;
                continue;
            }
            if (task.videoType === 'movie') {
                movie += 1;
                continue;
            }

            // 纳入所有未完结的 TV 任务（含 tracking 与异常任务，方便用户在日历看见待处理剧集）
            let group = tvGroups.get(tmdbId);
            if (!group) {
                group = {
                    tmdbId,
                    taskIds: [],
                    transferredCount: 0,
                    latestUpdateMs: 0,
                    fallbackTitle: task.resourceName || task.realFolderName || `#${tmdbId}`,
                };
                tvGroups.set(tmdbId, group);
            }
            if (task.id !== undefined && task.id !== null) {
                const numId = Number(task.id);
                if (!group.taskIds.includes(numId)) {
                    group.taskIds.push(numId);
                }
            }
            group.transferredCount += Number(task.currentEpisodes) || 0;
            if (task.lastFileUpdateTime) {
                const ts = new Date(task.lastFileUpdateTime).getTime();
                if (Number.isFinite(ts) && ts > group.latestUpdateMs) {
                    group.latestUpdateMs = ts;
                }
            }
        }

        const dayBuckets = new Map();
        for (const d of bounds.dates) {
            dayBuckets.set(d, []);
        }
        const unscheduled = [];

        const jobs = Array.from(tvGroups.values()).map((group) =>
            this.limit(async () => {
                let tvDetail;
                try {
                    tvDetail = await this.cache.wrap(
                        `discover:tv:${group.tmdbId}`,
                        TTL_DETAIL_SEC,
                        () => this.tmdbService._request(`/tv/${group.tmdbId}`, {})
                    );
                } catch (err) {
                    logger.warn(`[MediaDiscover] 拉取剧集 #${group.tmdbId} 详情失败: ${err.message}`);
                    unscheduled.push({
                        tmdbId: group.tmdbId,
                        title: group.fallbackTitle,
                        posterPath: '',
                        taskIds: [...group.taskIds],
                        reason: 'fetch_failed',
                    });
                    return;
                }

                const title = String(tvDetail?.name || tvDetail?.original_name || group.fallbackTitle).trim();
                const posterPath = tvDetail?.poster_path || '';
                const originCountry = Array.isArray(tvDetail?.origin_country) ? tvDetail.origin_country : [];
                const dateShifted = originCountry.some((c) => AMERICAS_SHIFT_COUNTRIES.has(c));

                const isEndedStatus = tvDetail?.status === 'Ended' || tvDetail?.status === 'Canceled';
                const nextEp = tvDetail?.next_episode_to_air;
                const lastEp = tvDetail?.last_episode_to_air;

                // 检查已完结剧集是否恰好在本周播出了大结局
                const lastEpRawDate = lastEp?.air_date || '';
                const lastEpDisplayDate = lastEpRawDate
                    ? (dateShifted ? addDaysYmd(lastEpRawDate, 1) : lastEpRawDate)
                    : '';
                const endedOutsideThisWeek = isEndedStatus
                    && !nextEp
                    && (!lastEpDisplayDate || lastEpDisplayDate < bounds.weekStart || lastEpDisplayDate > bounds.weekEnd);

                if (endedOutsideThisWeek) {
                    unscheduled.push({
                        tmdbId: group.tmdbId,
                        title,
                        posterPath,
                        taskIds: [...group.taskIds],
                        reason: 'ended',
                    });
                    return;
                }

                const currentSeason = Number(nextEp?.season_number ?? lastEp?.season_number ?? 1) || 1;

                let seasonDetail;
                try {
                    seasonDetail = await this.cache.wrap(
                        `discover:season:${group.tmdbId}:${currentSeason}`,
                        TTL_DETAIL_SEC,
                        () => this.tmdbService._request(`/tv/${group.tmdbId}/season/${currentSeason}`, {})
                    );
                } catch (err) {
                    logger.warn(`[MediaDiscover] 拉取剧集 #${group.tmdbId} S${currentSeason} 详情失败: ${err.message}`);
                    unscheduled.push({
                        tmdbId: group.tmdbId,
                        title,
                        posterPath,
                        taskIds: [...group.taskIds],
                        reason: 'fetch_failed',
                    });
                    return;
                }

                const episodes = Array.isArray(seasonDetail?.episodes) ? seasonDetail.episodes : [];
                let airedInSeason = 0;
                const matchedEpisodes = [];

                for (const ep of episodes) {
                    if (!ep || !ep.air_date) continue;
                    const displayDate = dateShifted ? addDaysYmd(ep.air_date, 1) : ep.air_date;
                    if (!displayDate) continue;

                    if (displayDate <= todayStr) {
                        airedInSeason += 1;
                    }
                    if (displayDate >= bounds.weekStart && displayDate <= bounds.weekEnd) {
                        matchedEpisodes.push({ ep, displayDate });
                    }
                }

                for (const { ep, displayDate } of matchedEpisodes) {
                    let syncState = 'upcoming';
                    if (displayDate <= todayStr) {
                        const dayStartMs = shanghaiDayStartMs(displayDate);
                        syncState = group.latestUpdateMs >= dayStartMs ? 'likely_synced' : 'pending';
                    }

                    const bucket = dayBuckets.get(displayDate);
                    if (bucket) {
                        bucket.push({
                            tmdbId: group.tmdbId,
                            title,
                            posterPath,
                            season: currentSeason,
                            episode: Number(ep.episode_number) || 1,
                            episodeName: ep.name || '',
                            airDate: displayDate,
                            rawAirDate: ep.air_date,
                            dateShifted,
                            syncState,
                            taskIds: [...group.taskIds],
                            transferredCount: group.transferredCount,
                            airedInSeason,
                        });
                    }
                }
            })
        );

        await Promise.all(jobs);

        const syncOrder = { pending: 0, upcoming: 1, likely_synced: 2 };
        const days = bounds.dates.map((date) => {
            const items = (dayBuckets.get(date) || []).sort((a, b) => {
                const diff = (syncOrder[a.syncState] ?? 9) - (syncOrder[b.syncState] ?? 9);
                if (diff !== 0) return diff;
                if (a.tmdbId !== b.tmdbId) return a.tmdbId.localeCompare(b.tmdbId);
                return a.episode - b.episode;
            });
            return { date, items };
        });

        unscheduled.sort((a, b) => a.tmdbId.localeCompare(b.tmdbId));

        return {
            today: todayStr,
            weekStart: bounds.weekStart,
            weekEnd: bounds.weekEnd,
            days,
            unscheduled,
            skipped: {
                noTmdb,
                movie,
            },
        };
    }
}

module.exports = {
    MediaDiscoverService,
    DiscoverError,
    sharedDiscoverCache,
    invalidateDiscoverLocalCache,
    getWeekBounds,
    addDaysYmd,
    getShanghaiTodayStr,
};
