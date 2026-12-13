<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import {
  Flame,
  Sparkles,
  Tv,
  Film,
  Star,
  Calendar,
  SlidersHorizontal,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  AlertTriangle,
  Inbox,
} from 'lucide-vue-next';
import {
  discoverApi,
  type DiscoverItem,
  type DiscoverListType,
  type DiscoverCategoryType,
  type DiscoverGenreKey,
  type DiscoverNetworkKey,
} from '../../api/discover';
import PosterCard from './PosterCard.vue';
import DiscoverFilterBar, { type FilterState } from './DiscoverFilterBar.vue';

const emit = defineEmits<{
  (e: 'select-item', item: DiscoverItem): void;
  (e: 'tmdb-missing'): void;
}>();

const route = useRoute();
const router = useRouter();

// 第一排：影视分类直选
const CATEGORIES: Array<{ id: 'boards' | DiscoverCategoryType; label: string; icon?: any }> = [
  { id: 'boards', label: '热榜推荐', icon: Flame },
  { id: 'cn_tv', label: '国产剧', icon: Tv },
  { id: 'tv', label: '全球剧集' },
  { id: 'movie', label: '电影', icon: Film },
  { id: 'guoman', label: '国漫' },
  { id: 'anime', label: '日漫番剧' },
  { id: 'variety', label: '综艺' },
  { id: 'doc', label: '纪录片' },
];

// 热榜子胶囊：豆瓣国内渠道（真实国内热度） + TMDB 全球权威榜
const BOARD_PILLS: Array<{ id: Exclude<DiscoverListType, 'discover'>; label: string; icon: any }> = [
  { id: 'douban_tv_domestic', label: '豆瓣国产剧', icon: Flame },
  { id: 'douban_tv_chinese_weekly', label: '华语口碑榜', icon: Star },
  { id: 'douban_movie_hot', label: '豆瓣热映电影', icon: Film },
  { id: 'douban_variety', label: '豆瓣热播综艺', icon: Sparkles },
  { id: 'douban_animation', label: '豆瓣热播动漫', icon: Tv },
  { id: 'douban_movie_weekly', label: '豆瓣口碑电影', icon: Star },
  { id: 'trending_day', label: 'TMDB 今日热门', icon: Flame },
  { id: 'trending_week', label: 'TMDB 本周飙升', icon: Sparkles },
  { id: 'on_the_air', label: 'TMDB 正在热播', icon: Tv },
  { id: 'upcoming_movie', label: '院线待映', icon: Calendar },
];

// 播出平台渠道（腾爱优芒B站央视 + 海外主流流媒体）
const NETWORK_PILLS: Array<{ id: DiscoverNetworkKey; label: string; domestic?: boolean }> = [
  { id: '', label: '全部平台', domestic: true },
  { id: 'tencent', label: '腾讯视频', domestic: true },
  { id: 'iqiyi', label: '爱奇艺', domestic: true },
  { id: 'youku', label: '优酷', domestic: true },
  { id: 'mango', label: '芒果TV', domestic: true },
  { id: 'bilibili', label: '哔哩哔哩', domestic: true },
  { id: 'cctv', label: '央视', domestic: true },
  { id: 'netflix', label: 'Netflix' },
  { id: 'disney', label: 'Disney+' },
  { id: 'hbo', label: 'HBO' },
  { id: 'apple', label: 'Apple TV+' },
];

// 题材类别胶囊
const GENRE_PILLS: Array<{ id: DiscoverGenreKey; label: string }> = [
  { id: '', label: '全部类别' },
  { id: 'action', label: '动作冒险' },
  { id: 'scifi', label: '科幻奇幻' },
  { id: 'mystery', label: '悬疑犯罪' },
  { id: 'comedy', label: '喜剧' },
  { id: 'romance', label: '爱情' },
  { id: 'drama', label: '剧情' },
  { id: 'thriller', label: '惊悚恐怖' },
  { id: 'animation', label: '动画' },
  { id: 'family', label: '家庭' },
  { id: 'war', label: '历史战争' },
];

const DOMESTIC_NETWORK_IDS = new Set<DiscoverNetworkKey>([
  'tencent',
  'iqiyi',
  'youku',
  'mango',
  'bilibili',
  'cctv',
]);

// 默认首屏直接展示“豆瓣热播国产剧”，贴合国内追剧习惯
const activeList = ref<DiscoverListType>('douban_tv_domestic');
const showMoreFilters = ref(false);
const page = ref(1);
const totalPages = ref(1);
const items = ref<DiscoverItem[]>([]);
const loading = ref(false);
const errorMsg = ref('');

const filters = reactive<FilterState>({
  type: 'cn_tv',
  genre: '',
  network: '',
  region: '',
  year: '',
  minRating: '',
  sort: 'popular',
});

const activeCategoryTab = computed<'boards' | DiscoverCategoryType>(() => {
  return activeList.value === 'discover' ? filters.type : 'boards';
});

const extraFilterCount = computed(() => {
  if (activeList.value !== 'discover') return 0;
  let c = 0;
  if (filters.region) c += 1;
  if (filters.year) c += 1;
  if (filters.minRating) c += 1;
  if (filters.sort !== 'popular') c += 1;
  return c;
});

const visibleNetworkPills = computed(() => {
  if (
    activeCategoryTab.value === 'cn_tv' ||
    activeCategoryTab.value === 'guoman' ||
    activeCategoryTab.value === 'variety'
  ) {
    return NETWORK_PILLS.filter((n) => n.domestic);
  }
  if (activeCategoryTab.value === 'anime') {
    return NETWORK_PILLS.filter((n) => n.id !== 'cctv' && n.id !== 'mango');
  }
  return NETWORK_PILLS;
});

const visibleGenrePills = computed(() => {
  if (
    activeCategoryTab.value === 'cn_tv' ||
    activeCategoryTab.value === 'guoman' ||
    activeCategoryTab.value === 'anime'
  ) {
    return GENRE_PILLS.filter((g) => g.id !== 'animation');
  }
  return GENRE_PILLS;
});

function restoreFromQuery() {
  const q = route.query;
  const qList = String(q.list || '') as DiscoverListType;
  const validLists: DiscoverListType[] = [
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
  ];
  if (validLists.includes(qList)) {
    activeList.value = qList;
  }
  const qPage = Number(q.page);
  if (Number.isFinite(qPage) && qPage >= 1 && qPage <= 20) {
    page.value = Math.trunc(qPage);
  }
  const validTypes: DiscoverCategoryType[] = [
    'cn_tv',
    'tv',
    'movie',
    'guoman',
    'anime',
    'variety',
    'doc',
  ];
  if (validTypes.includes(q.type as DiscoverCategoryType)) {
    filters.type = q.type as DiscoverCategoryType;
  }
  if (typeof q.genre === 'string' && GENRE_PILLS.some((g) => g.id === q.genre)) {
    filters.genre = q.genre as DiscoverGenreKey;
  }
  if (typeof q.network === 'string' && NETWORK_PILLS.some((n) => n.id === q.network)) {
    filters.network = q.network as DiscoverNetworkKey;
  }
  if (q.region === 'cn' || q.region === 'jp' || q.region === 'kr' || q.region === 'west') {
    filters.region = q.region;
  }
  if (typeof q.year === 'string' && /^\d{4}$/.test(q.year)) {
    filters.year = q.year;
  }
  const qRating = Number(q.minRating);
  if (qRating === 6 || qRating === 7 || qRating === 8) {
    filters.minRating = qRating;
  }
  if (q.sort === 'popular' || q.sort === 'rating' || q.sort === 'latest') {
    filters.sort = q.sort;
  }
  if (extraFilterCount.value > 0) {
    showMoreFilters.value = true;
  }
}

function syncQueryToUrl() {
  const nextQuery: Record<string, string> = {
    tab: 'feed',
    list: activeList.value,
  };
  if (page.value > 1) nextQuery.page = String(page.value);
  if (activeList.value === 'discover') {
    nextQuery.type = filters.type;
    if (filters.genre) nextQuery.genre = filters.genre;
    if (filters.network) nextQuery.network = filters.network;
    if (filters.region) nextQuery.region = filters.region;
    if (filters.year) nextQuery.year = filters.year;
    if (filters.minRating) nextQuery.minRating = String(filters.minRating);
    if (filters.sort !== 'popular') nextQuery.sort = filters.sort;
  }
  router.replace({ path: '/discover', query: nextQuery });
}

async function loadFeed() {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await discoverApi.getFeed({
      list: activeList.value,
      page: page.value,
      ...(activeList.value === 'discover'
        ? {
            type: filters.type,
            genre: filters.genre,
            network: filters.network,
            region: filters.region,
            year: filters.year,
            minRating: filters.minRating,
            sort: filters.sort,
          }
        : {}),
    });
    items.value = res.items || [];
    page.value = res.page || 1;
    totalPages.value = res.totalPages || 1;
  } catch (err: any) {
    if (err?.code === 'TMDB_NOT_CONFIGURED') {
      emit('tmdb-missing');
      return;
    }
    errorMsg.value = err?.message || '获取影视列表失败';
  } finally {
    loading.value = false;
  }
}

function selectCategory(id: 'boards' | DiscoverCategoryType) {
  if (id === 'boards') {
    if (activeList.value !== 'discover') return;
    activeList.value = 'douban_tv_domestic';
    page.value = 1;
    syncQueryToUrl();
    loadFeed();
    return;
  }

  const changed = activeList.value !== 'discover' || filters.type !== id;
  if (!changed) return;

  activeList.value = 'discover';
  filters.type = id;
  if (id === 'cn_tv' || id === 'guoman' || id === 'anime') {
    filters.region = '';
  }
  if ((id === 'cn_tv' || id === 'guoman' || id === 'variety') && filters.network && !DOMESTIC_NETWORK_IDS.has(filters.network)) {
    filters.network = '';
  }
  if (id === 'movie') {
    filters.network = '';
  }
  if (id === 'cn_tv' && filters.genre === 'animation') {
    filters.genre = '';
  }
  if (id === 'variety' || id === 'doc') {
    filters.genre = '';
  }
  page.value = 1;
  syncQueryToUrl();
  loadFeed();
}

function selectBoard(id: Exclude<DiscoverListType, 'discover'>) {
  if (activeList.value === id) return;
  activeList.value = id;
  page.value = 1;
  syncQueryToUrl();
  loadFeed();
}

function selectNetwork(netId: DiscoverNetworkKey) {
  if (activeList.value !== 'discover') {
    if (!netId) return;
    activeList.value = 'discover';
    filters.type = DOMESTIC_NETWORK_IDS.has(netId) ? 'cn_tv' : 'tv';
    filters.network = netId;
    filters.region = '';
    page.value = 1;
    syncQueryToUrl();
    loadFeed();
    return;
  }

  if (filters.network === netId) return;
  filters.network = netId;
  page.value = 1;
  syncQueryToUrl();
  loadFeed();
}

function selectGenre(genreId: DiscoverGenreKey) {
  if (activeList.value !== 'discover') {
    if (!genreId) return;
    const isMovieBoard =
      activeList.value === 'douban_movie_hot' ||
      activeList.value === 'douban_movie_weekly' ||
      activeList.value === 'top_rated_movie' ||
      activeList.value === 'upcoming_movie';
    const isDomesticBoard =
      activeList.value === 'douban_tv_domestic' ||
      activeList.value === 'douban_tv_chinese_weekly';
    activeList.value = 'discover';
    filters.type = isMovieBoard ? 'movie' : isDomesticBoard ? 'cn_tv' : 'tv';
    filters.genre = genreId === 'animation' && filters.type === 'cn_tv' ? '' : genreId;
    if (genreId === 'animation' && isDomesticBoard) {
      filters.type = 'guoman';
    }
    page.value = 1;
    syncQueryToUrl();
    loadFeed();
    return;
  }

  if (filters.genre === genreId) return;
  filters.genre = genreId;
  page.value = 1;
  syncQueryToUrl();
  loadFeed();
}

function toggleMoreFilters() {
  if (activeList.value !== 'discover' && !showMoreFilters.value) {
    activeList.value = 'discover';
    showMoreFilters.value = true;
    page.value = 1;
    syncQueryToUrl();
    loadFeed();
    return;
  }
  showMoreFilters.value = !showMoreFilters.value;
}

function onFiltersChange(next: FilterState) {
  Object.assign(filters, next);
  page.value = 1;
  syncQueryToUrl();
  loadFeed();
}

function resetFilters() {
  Object.assign(filters, {
    genre: '',
    network: '',
    region: '',
    year: '',
    minRating: '',
    sort: 'popular',
  });
  page.value = 1;
  syncQueryToUrl();
  loadFeed();
}

function changePage(nextPage: number) {
  if (nextPage < 1 || nextPage > totalPages.value || nextPage === page.value) return;
  page.value = nextPage;
  syncQueryToUrl();
  loadFeed();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

watch(
  () => filters.type,
  (t) => {
    if ((t === 'cn_tv' || t === 'guoman' || t === 'anime') && filters.region) {
      filters.region = '';
    }
    if (t === 'movie' && filters.network) {
      filters.network = '';
    }
  }
);

onMounted(() => {
  restoreFromQuery();
  loadFeed();
});
</script>

<template>
  <div class="space-y-3 sm:space-y-4">
    <!-- 一体化分类 + 榜单 + 平台渠道 + 类别筛选面板 -->
    <div class="settings-card !p-2.5 sm:!p-3.5 space-y-2">
      <!-- 第 1 排：影视分类直选 + 右侧固定筛选/刷新按钮 -->
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar flex-1 min-w-0 py-0.5 pr-1">
          <span class="text-xs text-slate-400 dark:text-slate-500 font-semibold shrink-0 hidden sm:inline w-8">分类</span>
          <button
            v-for="cat in CATEGORIES"
            :key="cat.id"
            type="button"
            class="inline-flex items-center gap-1 px-2.5 sm:px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer shrink-0 whitespace-nowrap"
            :class="
              activeCategoryTab === cat.id
                ? 'bg-blue-600 text-white shadow-xs shadow-blue-500/20'
                : 'bg-slate-100 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 hover:bg-slate-200/80 dark:hover:bg-slate-700'
            "
            @click="selectCategory(cat.id)"
          >
            <component :is="cat.icon" v-if="cat.icon" class="w-3.5 h-3.5 shrink-0" />
            <span>{{ cat.label }}</span>
          </button>
        </div>

        <div class="flex items-center gap-1.5 pl-2 border-l border-slate-200/80 dark:border-slate-700/80 shrink-0">
          <button
            type="button"
            class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
            :class="
              showMoreFilters || extraFilterCount > 0
                ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-800/60'
                : 'bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300'
            "
            @click="toggleMoreFilters"
          >
            <SlidersHorizontal class="w-3.5 h-3.5" />
            <span>筛选</span>
            <span
              v-if="extraFilterCount > 0"
              class="px-1 rounded-full bg-indigo-600 text-white text-[10px] leading-4 font-bold"
            >
              {{ extraFilterCount }}
            </span>
          </button>

          <button
            type="button"
            :disabled="loading"
            title="刷新列表"
            class="p-1.5 sm:px-2.5 sm:py-1.5 inline-flex items-center gap-1 rounded-lg text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer"
            @click="loadFeed"
          >
            <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': loading }" />
            <span class="hidden md:inline">刷新</span>
          </button>
        </div>
      </div>

      <!-- 当处于“热榜推荐”时：豆瓣国内热播渠道 + TMDB 全球榜单 -->
      <div
        v-if="activeCategoryTab === 'boards'"
        class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-2 border-t border-slate-100 dark:border-slate-800/80"
      >
        <span class="text-xs text-slate-400 dark:text-slate-500 font-semibold shrink-0 w-8">榜单</span>
        <button
          v-for="b in BOARD_PILLS"
          :key="b.id"
          type="button"
          class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs transition-colors cursor-pointer shrink-0 whitespace-nowrap"
          :class="
            activeList === b.id
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-400/50 font-semibold'
              : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          "
          @click="selectBoard(b.id)"
        >
          <component :is="b.icon" class="w-3 h-3 shrink-0" />
          <span>{{ b.label }}</span>
        </button>
      </div>

      <!-- 播出平台渠道行（腾爱优芒B站央视 + 海外流媒体；电影分类下隐藏） -->
      <div
        v-if="activeCategoryTab !== 'movie'"
        class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-2 border-t border-slate-100 dark:border-slate-800/80"
      >
        <span class="text-xs text-slate-400 dark:text-slate-500 font-semibold shrink-0 w-8">平台</span>
        <button
          v-for="net in visibleNetworkPills"
          :key="net.id || 'all-net'"
          type="button"
          class="px-2.5 py-1 rounded-lg text-xs transition-colors cursor-pointer shrink-0 whitespace-nowrap"
          :class="
            (activeList === 'discover' ? filters.network === net.id : net.id === '')
              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 font-semibold'
              : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          "
          @click="selectNetwork(net.id)"
        >
          {{ net.label }}
        </button>
      </div>

      <!-- 类别 / 题材行（综艺/纪录片分类下无需重复显示） -->
      <div
        v-if="activeCategoryTab !== 'variety' && activeCategoryTab !== 'doc'"
        class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pt-2 border-t border-slate-100 dark:border-slate-800/80"
      >
        <span class="text-xs text-slate-400 dark:text-slate-500 font-semibold shrink-0 w-8">类别</span>
        <button
          v-for="g in visibleGenrePills"
          :key="g.id || 'all'"
          type="button"
          class="px-2.5 py-1 rounded-lg text-xs transition-colors cursor-pointer shrink-0 whitespace-nowrap"
          :class="
            (activeList === 'discover' ? filters.genre === g.id : g.id === '')
              ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-300 border border-blue-200 dark:border-blue-800 font-semibold'
              : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
          "
          @click="selectGenre(g.id)"
        >
          {{ g.label }}
        </button>
      </div>

      <!-- 可展开细筛（地区 / 年份 / 评分 / 排序） -->
      <DiscoverFilterBar
        v-if="showMoreFilters && activeList === 'discover'"
        :model-value="filters"
        @update:model-value="onFiltersChange"
        @reset="resetFilters"
      />
    </div>

    <!-- 网络错误横幅 -->
    <div
      v-if="errorMsg"
      class="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 flex items-center justify-between gap-3 text-xs text-amber-700 dark:text-amber-300"
    >
      <div class="flex items-center gap-2">
        <AlertTriangle class="w-4 h-4 shrink-0" />
        <span>{{ errorMsg }}</span>
      </div>
      <button
        type="button"
        class="px-3 py-1 rounded-lg bg-amber-600 text-white font-semibold cursor-pointer shrink-0"
        @click="loadFeed"
      >
        重试
      </button>
    </div>

    <!-- 骨架占位 -->
    <div
      v-if="loading && items.length === 0"
      class="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 xl:grid-cols-6 gap-2.5 sm:gap-3.5"
    >
      <div
        v-for="n in 12"
        :key="n"
        class="rounded-xl overflow-hidden bg-white dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-700/60 animate-pulse"
      >
        <div class="aspect-[2/3] bg-slate-200 dark:bg-slate-700/70" />
        <div class="p-2 sm:p-2.5 space-y-1.5">
          <div class="h-3 bg-slate-200 dark:bg-slate-700 rounded w-3/4" />
          <div class="h-2.5 bg-slate-100 dark:bg-slate-800 rounded w-1/2" />
        </div>
      </div>
    </div>

    <!-- 海报网格 -->
    <div
      v-else-if="items.length > 0"
      class="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 xl:grid-cols-6 gap-2.5 sm:gap-3.5"
    >
      <PosterCard
        v-for="it in items"
        :key="`${it.mediaType}:${it.tmdbId}`"
        :item="it"
        @select="emit('select-item', $event)"
      />
    </div>

    <!-- 空状态 -->
    <div
      v-else-if="!loading"
      class="settings-card !py-14 flex flex-col items-center justify-center text-center gap-2 text-slate-400"
    >
      <Inbox class="w-10 h-10 opacity-50" />
      <p class="text-sm font-medium text-slate-600 dark:text-slate-300">暂无匹配的影视条目</p>
      <p class="text-xs">可尝试切换其他分类、平台渠道或放宽筛选条件</p>
    </div>

    <!-- 分页器 -->
    <div
      v-if="items.length > 0 && totalPages > 1"
      class="flex items-center justify-center gap-3 pt-2"
    >
      <button
        type="button"
        :disabled="page <= 1 || loading"
        class="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
        @click="changePage(page - 1)"
      >
        <ChevronLeft class="w-4 h-4" />
        <span>上一页</span>
      </button>
      <span class="text-xs text-slate-500 dark:text-slate-400 font-mono">
        第 {{ page }} / {{ totalPages }} 页
      </span>
      <button
        type="button"
        :disabled="page >= totalPages || loading"
        class="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-semibold bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 disabled:opacity-40 cursor-pointer"
        @click="changePage(page + 1)"
      >
        <span>下一页</span>
        <ChevronRight class="w-4 h-4" />
      </button>
    </div>
  </div>
</template>
