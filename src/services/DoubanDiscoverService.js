'use strict';

const got = require('got');
const ProxyUtil = require('../utils/ProxyUtil');
const logger = require('../utils/logger');

const DOUBAN_COLLECTIONS = {
    douban_tv_domestic: {
        collection: 'tv_domestic',
        mediaType: 'tv',
        originDefault: ['CN'],
    },
    douban_tv_chinese_weekly: {
        collection: 'tv_chinese_best_weekly',
        mediaType: 'tv',
        originDefault: ['CN'],
    },
    douban_variety: {
        collection: 'tv_variety_show',
        mediaType: 'tv',
        originDefault: ['CN'],
    },
    douban_animation: {
        collection: 'tv_animation',
        mediaType: 'tv',
        originDefault: [],
    },
    douban_movie_hot: {
        collection: 'movie_real_time_hotest',
        mediaType: 'movie',
        originDefault: [],
    },
    douban_movie_weekly: {
        collection: 'movie_weekly_best',
        mediaType: 'movie',
        originDefault: [],
    },
};

const DOUBAN_HEADERS = {
    Referer: 'https://m.douban.com/movie/',
    'User-Agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    Accept: 'application/json, text/plain, */*',
};

/**
 * 解析豆瓣 card_subtitle（形如 "2026 / 中国大陆 / 剧情 古装 / 张黎 / 成毅 林更新"）
 */
function parseCardSubtitle(subtitle = '') {
    const parts = String(subtitle || '')
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);

    let year = '';
    const genreLabels = [];
    const originCountry = [];

    for (const part of parts) {
        const ym = part.match(/\b(19\d\d|20[0-3]\d)\b/);
        if (!year && ym) {
            year = ym[1];
            continue;
        }
        if (/中国大陆|内地/.test(part)) {
            if (!originCountry.includes('CN')) originCountry.push('CN');
            continue;
        }
        if (/中国香港|香港/.test(part)) {
            if (!originCountry.includes('HK')) originCountry.push('HK');
            continue;
        }
        if (/中国台湾|台湾/.test(part)) {
            if (!originCountry.includes('TW')) originCountry.push('TW');
            continue;
        }
        if (/日本/.test(part)) {
            if (!originCountry.includes('JP')) originCountry.push('JP');
            continue;
        }
        if (/韩国/.test(part)) {
            if (!originCountry.includes('KR')) originCountry.push('KR');
            continue;
        }
        if (/美国|英国/.test(part)) {
            if (!originCountry.includes('US')) originCountry.push('US');
            continue;
        }

        // 提取常见中文题材词
        const tokens = part.split(/\s+/).filter(Boolean);
        const knownGenreRe = /^(剧情|喜剧|动作|爱情|科幻|动画|悬疑|惊悚|恐怖|犯罪|奇幻|冒险|家庭|古装|武侠|历史|战争|纪录片|真人秀|脱口秀|音乐|歌舞|传记|运动|短片)$/;
        const matchedGenres = tokens.filter((t) => knownGenreRe.test(t));
        if (matchedGenres.length > 0 && genreLabels.length === 0) {
            genreLabels.push(...matchedGenres.slice(0, 3));
        }
    }

    return { year, genreLabels, originCountry };
}

class DoubanDiscoverService {
    static isDoubanList(listKey) {
        return Boolean(listKey && Object.prototype.hasOwnProperty.call(DOUBAN_COLLECTIONS, listKey));
    }

    async fetchCollection(listKey, page = 1, pageSize = 24) {
        const meta = DOUBAN_COLLECTIONS[listKey];
        if (!meta) {
            throw new Error(`未知的豆瓣榜单标识: ${listKey}`);
        }

        const safePage = Math.min(Math.max(Math.trunc(Number(page) || 1), 1), 10);
        const start = (safePage - 1) * pageSize;
        const url = `https://m.douban.com/rexxar/api/v2/subject_collection/${meta.collection}/items`;

        // 豆瓣为国内站点，默认直连即可高速访问；仅当显式配置了 system 代理且直连失败时兜底
        let res;
        try {
            res = await got(url, {
                searchParams: { start, count: pageSize },
                headers: DOUBAN_HEADERS,
                timeout: { connect: 4000, request: 7000 },
            }).json();
        } catch (directErr) {
            const proxy = ProxyUtil.getProxyAgent('tmdb');
            if (proxy && Object.keys(proxy).length > 0) {
                logger.debug(`[DoubanDiscover] 直连豆瓣失败(${directErr.message})，尝试代理重试`);
                res = await got(url, {
                    searchParams: { start, count: pageSize },
                    headers: DOUBAN_HEADERS,
                    agent: proxy,
                    timeout: { connect: 5000, request: 8000 },
                }).json();
            } else {
                throw directErr;
            }
        }

        const rawItems = Array.isArray(res?.subject_collection_items) ? res.subject_collection_items : [];
        const total = Number(res?.total) || rawItems.length;
        const totalPages = Math.max(Math.min(Math.ceil(total / pageSize), 10), 1);

        const items = rawItems
            .map((it) => this._normalizeItem(it, meta))
            .filter(Boolean);

        return {
            items,
            page: safePage,
            totalPages,
        };
    }

    _normalizeItem(it, meta) {
        if (!it || !it.id) return null;
        const parsedSub = parseCardSubtitle(it.card_subtitle || '');
        const year = String(it.year || parsedSub.year || '').trim();
        const coverUrl = it.pic?.normal || it.pic?.large || it.cover?.url || '';
        const ratingVal = typeof it.rating?.value === 'number'
            ? Math.round(it.rating.value * 10) / 10
            : 0;
        const overview = String(it.comment || it.description || it.card_subtitle || '').trim();
        const originCountry = parsedSub.originCountry.length > 0
            ? parsedSub.originCountry
            : [...meta.originDefault];

        // 补齐隐含 genreIds 以复用前端分类角标逻辑
        const genreIds = [];
        if (meta.collection === 'tv_variety_show' || parsedSub.genreLabels.includes('真人秀')) {
            genreIds.push(10764);
        } else if (meta.collection === 'tv_animation' || parsedSub.genreLabels.includes('动画')) {
            genreIds.push(16);
        } else if (parsedSub.genreLabels.includes('纪录片')) {
            genreIds.push(99);
        }

        return {
            tmdbId: `douban:${it.id}`,
            doubanId: String(it.id),
            source: 'douban',
            mediaType: it.type === 'movie' ? 'movie' : meta.mediaType,
            title: String(it.title || '').trim(),
            originalTitle: String(it.original_title || '').trim(),
            year,
            overview,
            rating: ratingVal,
            voteCount: Number(it.rating?.count) || 0,
            posterPath: coverUrl,
            backdropPath: '',
            genreIds,
            genreLabels: parsedSub.genreLabels,
            originCountry,
            episodesInfo: String(it.episodes_info || '').trim(),
            cardSubtitle: String(it.card_subtitle || '').trim(),
        };
    }
}

module.exports = {
    DoubanDiscoverService,
    DOUBAN_COLLECTIONS,
    parseCardSubtitle,
};
