import { http } from './request';

export type DiscoverLocalStateType = 'tracking' | 'completed' | 'error' | 'none';

export interface DiscoverLocalState {
  state: DiscoverLocalStateType;
  taskIds: number[];
}

export interface DiscoverItem {
  tmdbId: string;
  doubanId?: string;
  source?: 'douban' | 'tmdb';
  mediaType: 'tv' | 'movie';
  title: string;
  originalTitle: string;
  year: string;
  overview: string;
  rating: number;
  voteCount: number;
  posterPath: string;
  backdropPath: string;
  genreIds: number[];
  genreLabels?: string[];
  originCountry: string[];
  episodesInfo?: string;
  cardSubtitle?: string;
  local: DiscoverLocalState;
}

export type DiscoverListType =
  | 'douban_tv_domestic'
  | 'douban_tv_chinese_weekly'
  | 'douban_variety'
  | 'douban_animation'
  | 'douban_movie_hot'
  | 'douban_movie_weekly'
  | 'trending_day'
  | 'trending_week'
  | 'on_the_air'
  | 'top_rated_movie'
  | 'upcoming_movie'
  | 'discover';

export type DiscoverCategoryType = 'cn_tv' | 'tv' | 'movie' | 'guoman' | 'anime' | 'variety' | 'doc';

export type DiscoverNetworkKey =
  | ''
  | 'tencent'
  | 'iqiyi'
  | 'youku'
  | 'mango'
  | 'bilibili'
  | 'cctv'
  | 'netflix'
  | 'disney'
  | 'apple'
  | 'hbo';

export type DiscoverGenreKey =
  | ''
  | 'action'
  | 'scifi'
  | 'mystery'
  | 'comedy'
  | 'romance'
  | 'drama'
  | 'thriller'
  | 'animation'
  | 'family'
  | 'war'
  | 'doc';

export interface DiscoverFeedQuery {
  list: DiscoverListType;
  type?: DiscoverCategoryType;
  genre?: DiscoverGenreKey;
  network?: DiscoverNetworkKey;
  region?: '' | 'cn' | 'jp' | 'kr' | 'jpkr' | 'west';
  year?: string;
  minRating?: number | '';
  sort?: 'popular' | 'rating' | 'latest';
  page?: number;
}

export const TMDB_GENRE_LABELS: Record<number, string> = {
  28: '动作',
  12: '冒险',
  16: '动画',
  35: '喜剧',
  80: '犯罪',
  99: '纪录',
  18: '剧情',
  10751: '家庭',
  14: '奇幻',
  36: '历史',
  27: '恐怖',
  10402: '音乐',
  9648: '悬疑',
  10749: '爱情',
  878: '科幻',
  10770: '电视电影',
  53: '惊悚',
  10752: '战争',
  37: '西部',
  10759: '动作冒险',
  10762: '少儿',
  10763: '新闻',
  10764: '综艺',
  10765: '科幻奇幻',
  10766: '剧集',
  10767: '脱口秀',
  10768: '战争',
};

export function formatItemGenreTags(genreIds?: number[], max = 2): string[] {
  if (!Array.isArray(genreIds) || genreIds.length === 0) return [];
  const names: string[] = [];
  for (const id of genreIds) {
    const label = TMDB_GENRE_LABELS[id];
    if (label && !names.includes(label) && label !== '剧集') {
      names.push(label);
      if (names.length >= max) break;
    }
  }
  return names;
}

export function inferCategoryBadge(item: Pick<DiscoverItem, 'mediaType' | 'genreIds' | 'originCountry'>): string {
  const g = item.genreIds || [];
  if (g.includes(99)) return '纪录';
  if (g.includes(10764) || g.includes(10767)) return '综艺';
  if (g.includes(16)) {
    if (item.mediaType === 'movie') return '动画电影';
    if (item.originCountry?.includes('CN')) return '国漫';
    return '动漫';
  }
  if (item.mediaType === 'tv' && item.originCountry?.includes('CN')) {
    return '国产剧';
  }
  return item.mediaType === 'movie' ? '电影' : '剧集';
}

export interface DiscoverFeedResponse {
  items: DiscoverItem[];
  page: number;
  totalPages: number;
}

export interface DiscoverSeasonSummary {
  seasonNumber: number;
  name: string;
  episodeCount: number;
  airDate: string;
}

export interface DiscoverDetailResponse {
  item: DiscoverItem;
  status: string;
  numberOfSeasons: number;
  numberOfEpisodes: number;
  runtime: number;
  genres: string[];
  seasons: DiscoverSeasonSummary[];
  nextEpisode: {
    season: number;
    episode: number;
    name: string;
    airDate: string;
  } | null;
  searchKeywords: string[];
}

export interface CalendarEpisodeItem {
  tmdbId: string;
  title: string;
  posterPath: string;
  season: number;
  episode: number;
  episodeName: string;
  airDate: string;
  rawAirDate: string;
  dateShifted: boolean;
  syncState: 'upcoming' | 'likely_synced' | 'pending';
  taskIds: number[];
  transferredCount: number;
  airedInSeason: number;
}

export interface CalendarDayBucket {
  date: string;
  items: CalendarEpisodeItem[];
}

export interface CalendarUnscheduledItem {
  tmdbId: string;
  title: string;
  posterPath: string;
  taskIds: number[];
  reason: 'ended' | 'fetch_failed';
}

export interface DiscoverCalendarResponse {
  today: string;
  weekStart: string;
  weekEnd: string;
  days: CalendarDayBucket[];
  unscheduled: CalendarUnscheduledItem[];
  skipped: {
    noTmdb: number;
    movie: number;
  };
}

export function buildPosterProxyUrl(posterPath?: string): string {
  if (!posterPath) return '';
  return `/api/tmdb-organize/poster-proxy?path=${encodeURIComponent(posterPath)}`;
}

export const discoverApi = {
  getFeed(params: DiscoverFeedQuery): Promise<DiscoverFeedResponse> {
    return http.get<DiscoverFeedResponse>('/api/discover/feed', { params });
  },

  getDetail(
    mediaType: 'tv' | 'movie',
    tmdbId: string,
    seedMeta?: { title?: string; year?: string; overview?: string; rating?: number; posterPath?: string }
  ): Promise<DiscoverDetailResponse> {
    return http.get<DiscoverDetailResponse>(
      `/api/discover/detail/${mediaType}/${encodeURIComponent(tmdbId)}`,
      { params: seedMeta }
    );
  },

  getCalendar(params: { week?: string; refresh?: 1 | 0 } = {}): Promise<DiscoverCalendarResponse> {
    return http.get<DiscoverCalendarResponse>('/api/discover/calendar', { params });
  },
};
