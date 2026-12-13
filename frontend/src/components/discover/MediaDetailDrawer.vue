<script setup lang="ts">
import { ref, computed, watch, onUnmounted, nextTick } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import {
  X,
  Star,
  Search,
  ExternalLink,
  Copy,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  RefreshCw,
  Settings,
  Tv,
  Film,
} from 'lucide-vue-next';
import {
  discoverApi,
  buildPosterProxyUrl,
  formatItemGenreTags,
  inferCategoryBadge,
  type DiscoverItem,
  type DiscoverDetailResponse,
} from '../../api/discover';
import { pansouApi, type PansouResourceItem } from '../../api/pansou';

const props = defineProps<{
  modelValue: boolean;
  seedItem: DiscoverItem | null;
  pansouAvailable: boolean | null;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', val: boolean): void;
}>();

const router = useRouter();

const loadingDetail = ref(false);
const detailError = ref('');
const detail = ref<DiscoverDetailResponse | null>(null);

const searchingPansou = ref(false);
const pansouSearched = ref(false);
const pansouError = ref('');
const pansouUsedKeyword = ref('');
const customKeyword = ref('');
const candidates = ref<PansouResourceItem[]>([]);
const pansouSectionRef = ref<HTMLElement | null>(null);

// 移动端下拉手势关闭支持
const dragOffsetY = ref(0);
const isDragging = ref(false);
let touchStartY = 0;

const activeItem = computed<DiscoverItem | null>(() => detail.value?.item || props.seedItem);
const posterUrl = computed(() => buildPosterProxyUrl(activeItem.value?.posterPath));
const categoryBadge = computed(() => (activeItem.value ? inferCategoryBadge(activeItem.value) : '剧集'));
const displayGenres = computed(() => {
  if (detail.value?.genres?.length) return detail.value.genres;
  if (activeItem.value?.genreLabels?.length) return activeItem.value.genreLabels;
  return formatItemGenreTags(activeItem.value?.genreIds, 4);
});

const resolvedNumericTmdbId = computed(() => {
  const id = String(detail.value?.item?.tmdbId || props.seedItem?.tmdbId || '').trim();
  return /^\d+$/.test(id) ? id : '';
});

async function fetchDetail() {
  if (!props.seedItem) return;
  loadingDetail.value = true;
  detailError.value = '';
  detail.value = null;
  candidates.value = [];
  pansouSearched.value = false;
  pansouError.value = '';
  pansouUsedKeyword.value = '';
  customKeyword.value = props.seedItem.title || '';

  try {
    const isDouban = String(props.seedItem.tmdbId || '').startsWith('douban:');
    const res = await discoverApi.getDetail(
      props.seedItem.mediaType,
      props.seedItem.tmdbId,
      isDouban
        ? {
            title: props.seedItem.title,
            year: props.seedItem.year,
            overview: props.seedItem.overview,
            rating: props.seedItem.rating,
            posterPath: props.seedItem.posterPath,
          }
        : undefined
    );
    detail.value = res;
    if (res.item?.title) {
      customKeyword.value = res.item.title;
    }
  } catch (err: any) {
    detailError.value = err?.message || '获取影视详情失败';
  } finally {
    loadingDetail.value = false;
  }
}

watch(
  () => props.modelValue,
  (open) => {
    dragOffsetY.value = 0;
    isDragging.value = false;
    if (typeof document !== 'undefined') {
      document.body.style.overflow = open ? 'hidden' : '';
    }
  }
);

watch(
  () => [props.modelValue, props.seedItem?.tmdbId, props.seedItem?.mediaType],
  ([open]) => {
    if (open && props.seedItem) {
      fetchDetail();
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  if (typeof document !== 'undefined') {
    document.body.style.overflow = '';
  }
});

function closeDrawer() {
  dragOffsetY.value = 0;
  isDragging.value = false;
  emit('update:modelValue', false);
}

function handleTouchStart(e: TouchEvent) {
  if (!e.touches.length) return;
  touchStartY = e.touches[0].clientY;
  isDragging.value = true;
}

function handleTouchMove(e: TouchEvent) {
  if (!isDragging.value || !e.touches.length) return;
  const delta = e.touches[0].clientY - touchStartY;
  dragOffsetY.value = delta > 0 ? delta : 0;
}

function handleTouchEnd() {
  if (!isDragging.value) return;
  isDragging.value = false;
  if (dragOffsetY.value > 80) {
    closeDrawer();
  } else {
    dragOffsetY.value = 0;
  }
}

async function runPansouSearch(manualKw?: string) {
  if (props.pansouAvailable === false) {
    ElMessage.warning('尚未配置可用的盘搜服务，请先前往系统设置配置 PanSou 地址');
    return;
  }

  nextTick(() => {
    pansouSectionRef.value?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  const keywords =
    manualKw && manualKw.trim()
      ? [manualKw.trim()]
      : detail.value?.searchKeywords?.length
        ? detail.value.searchKeywords
        : [activeItem.value?.title || ''].filter(Boolean);

  if (!keywords.length) return;

  searchingPansou.value = true;
  pansouSearched.value = true;
  pansouError.value = '';
  candidates.value = [];

  try {
    for (const kw of keywords) {
      pansouUsedKeyword.value = kw;
      const list = await pansouApi.search(kw);
      if (Array.isArray(list) && list.length > 0) {
        candidates.value = list;
        break;
      }
    }
  } catch (err: any) {
    pansouError.value = err?.message || '盘搜检索失败，请检查服务连通性';
  } finally {
    searchingPansou.value = false;
  }
}

function goCreateTaskWithPrefill(resource?: PansouResourceItem) {
  const item = activeItem.value;
  if (!item) return;

  const query: Record<string, string> = {
    create: '1',
    source: 'discover',
    videoType: item.mediaType,
    title: item.title,
  };
  if (resolvedNumericTmdbId.value) {
    query.tmdbId = resolvedNumericTmdbId.value;
  } else {
    query.enableTmdb = '0';
  }
  if (item.year) query.year = item.year;
  if (item.posterPath && !item.posterPath.includes('doubanio.com')) {
    query.posterPath = item.posterPath;
  }
  if (item.mediaType === 'tv' && detail.value?.numberOfEpisodes) {
    query.totalEpisodes = String(detail.value.numberOfEpisodes);
  }
  if (resource) {
    const shareUrl = resource.url || resource.link || '';
    if (shareUrl) query.shareUrl = shareUrl;
    if (resource.password) query.accessCode = resource.password;
  }

  closeDrawer();
  router.push({ path: '/tasks', query });
}

function goViewExistingTask() {
  const title = activeItem.value?.title || '';
  closeDrawer();
  router.push({
    path: '/tasks',
    query: title ? { search: title } : {},
  });
}

async function copyTitle() {
  const title = activeItem.value?.title || '';
  if (!title) return;
  try {
    await navigator.clipboard.writeText(title);
    ElMessage.success(`已复制片名：${title}`);
  } catch {
    ElMessage.warning('复制失败，请手动选中复制');
  }
}
</script>

<template>
  <teleport to="body">
    <!-- 移动端：底部弹出圆角 Bottom Sheet；桌面端 (md+)：居中圆角弹窗 -->
    <div
      v-if="modelValue && activeItem"
      class="fixed inset-0 z-50 flex items-end md:items-center justify-center bg-slate-900/55 backdrop-blur-xs md:p-6"
      @click="closeDrawer"
    >
      <div
        class="discover-modal-panel w-full md:max-w-xl lg:max-w-2xl bg-white dark:bg-slate-900 rounded-t-3xl md:rounded-2xl shadow-2xl border-t md:border border-slate-200/90 dark:border-slate-800 flex flex-col max-h-[86vh] md:max-h-[84vh] overflow-hidden"
        :style="dragOffsetY > 0 ? { transform: `translateY(${dragOffsetY}px)`, transition: isDragging ? 'none' : 'transform 0.2s ease' } : undefined"
        @click.stop
      >
        <!-- 移动端顶部下拉关闭把手 + 标题顶栏 -->
        <div
          class="shrink-0 select-none border-b border-slate-100 dark:border-slate-800"
          @touchstart.passive="handleTouchStart"
          @touchmove.passive="handleTouchMove"
          @touchend="handleTouchEnd"
        >
          <div class="md:hidden pt-2.5 pb-1 flex justify-center cursor-pointer" @click="closeDrawer">
            <div class="w-10 h-1.5 rounded-full bg-slate-300 dark:bg-slate-700" />
          </div>

          <div class="px-4 sm:px-5 py-2.5 sm:py-3.5 flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 min-w-0">
              <span
                class="px-2 py-0.5 rounded-md text-[11px] font-semibold shrink-0"
                :class="
                  activeItem.mediaType === 'movie'
                    ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
                    : 'bg-blue-500/10 text-blue-600 dark:text-blue-400'
                "
              >
                {{ categoryBadge }}
              </span>
              <h3 class="text-sm sm:text-base font-bold text-slate-900 dark:text-white truncate">
                {{ activeItem.title }}
              </h3>
            </div>
            <button
              type="button"
              class="p-1.5 rounded-full text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 bg-slate-100/80 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer shrink-0"
              @click="closeDrawer"
            >
              <X class="w-4 h-4" />
            </button>
          </div>
        </div>

        <!-- 滚动主体（移动端隐藏粗滚动条） -->
        <div class="flex-1 overflow-y-auto no-scrollbar sm:custom-scrollbar p-4 sm:p-5 space-y-4 text-sm">
          <!-- 影视概览 -->
          <div class="flex gap-3.5 sm:gap-4">
            <div class="w-24 sm:w-28 aspect-[2/3] rounded-xl overflow-hidden bg-slate-100 dark:bg-slate-800 shrink-0 border border-slate-200/70 dark:border-slate-700 shadow-xs">
              <img
                v-if="posterUrl"
                :src="posterUrl"
                :alt="activeItem.title"
                class="w-full h-full object-cover"
              />
              <div v-else class="w-full h-full flex items-center justify-center text-slate-400">
                <Tv v-if="activeItem.mediaType === 'tv'" class="w-7 h-7" />
                <Film v-else class="w-7 h-7" />
              </div>
            </div>

            <div class="flex-1 min-w-0 space-y-1.5">
              <div class="flex flex-wrap items-center gap-1.5">
                <span
                  v-if="activeItem.rating > 0"
                  class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400 text-xs font-bold border border-amber-200/60 dark:border-amber-800/50"
                >
                  <Star class="w-3 h-3 fill-current" />
                  {{ activeItem.rating.toFixed(1) }}
                </span>
                <span v-if="activeItem.year" class="text-xs text-slate-500 dark:text-slate-400 font-mono">
                  {{ activeItem.year }}
                </span>
                <span v-if="resolvedNumericTmdbId" class="text-[11px] text-slate-400 font-mono">
                  TMDB #{{ resolvedNumericTmdbId }}
                </span>
                <span v-else-if="props.seedItem?.doubanId" class="text-[11px] text-emerald-600 dark:text-emerald-400 font-mono">
                  豆瓣 #{{ props.seedItem.doubanId }}
                </span>
                <span
                  v-if="props.seedItem?.episodesInfo"
                  class="px-1.5 py-0.2 rounded bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 text-[11px] font-medium"
                >
                  {{ props.seedItem.episodesInfo }}
                </span>
              </div>

              <p
                v-if="activeItem.originalTitle && activeItem.originalTitle !== activeItem.title"
                class="text-xs text-slate-400 dark:text-slate-500 truncate"
              >
                原名：{{ activeItem.originalTitle }}
              </p>

              <!-- 题材类别标签 -->
              <div v-if="displayGenres.length" class="flex flex-wrap gap-1">
                <span
                  v-for="g in displayGenres"
                  :key="g"
                  class="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[11px]"
                >
                  {{ g }}
                </span>
              </div>

              <div v-if="detail && activeItem.mediaType === 'tv'" class="text-xs text-slate-500 dark:text-slate-400 space-y-0.5">
                <div>共 {{ detail.numberOfSeasons }} 季 · {{ detail.numberOfEpisodes || '?' }} 集</div>
                <div v-if="detail.nextEpisode" class="text-blue-600 dark:text-blue-400 font-medium">
                  下集：S{{ String(detail.nextEpisode.season).padStart(2, '0') }}E{{ String(detail.nextEpisode.episode).padStart(2, '0') }}（{{ detail.nextEpisode.airDate }}）
                </div>
              </div>

              <div class="pt-1 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
                  @click="copyTitle"
                >
                  <Copy class="w-3 h-3" />
                  <span>复制片名</span>
                </button>
              </div>
            </div>
          </div>

          <!-- 简介 -->
          <div class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200/70 dark:border-slate-800 text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            <span v-if="loadingDetail && !activeItem.overview" class="text-slate-400">正在加载详情...</span>
            <span v-else>{{ activeItem.overview || '暂无中文简介' }}</span>
          </div>

          <div
            v-if="detailError"
            class="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-700 dark:text-amber-300 flex items-center justify-between gap-2"
          >
            <span>{{ detailError }}</span>
            <button type="button" class="underline font-semibold cursor-pointer shrink-0" @click="fetchDetail">重试</button>
          </div>

          <!-- 本地已追更提示条 -->
          <div
            v-if="activeItem.local?.state !== 'none'"
            class="p-3 rounded-xl border flex items-center justify-between gap-3"
            :class="
              activeItem.local.state === 'error'
                ? 'bg-rose-50/70 dark:bg-rose-950/30 border-rose-200 dark:border-rose-800/60 text-rose-700 dark:text-rose-300'
                : 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-800/60 text-emerald-700 dark:text-emerald-300'
            "
          >
            <div class="flex items-center gap-2 text-xs font-medium">
              <AlertTriangle v-if="activeItem.local.state === 'error'" class="w-4 h-4 shrink-0" />
              <CheckCircle2 v-else class="w-4 h-4 shrink-0" />
              <span>
                已有 {{ activeItem.local.taskIds.length }} 个任务（{{
                  activeItem.local.state === 'completed' ? '已完结' : activeItem.local.state === 'error' ? '异常待排查' : '追更中'
                }}）
              </span>
            </div>
            <button
              type="button"
              class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-semibold bg-white dark:bg-slate-800 border border-current/20 hover:opacity-90 cursor-pointer shrink-0"
              @click="goViewExistingTask"
            >
              <span>查看任务</span>
              <ArrowRight class="w-3.5 h-3.5" />
            </button>
          </div>

          <!-- 分季信息（横向紧凑滚动或双列） -->
          <div v-if="detail?.seasons && detail.seasons.length > 0" class="space-y-1.5">
            <h4 class="text-xs font-bold text-slate-700 dark:text-slate-300">分季概览</h4>
            <div class="flex gap-2 overflow-x-auto no-scrollbar pb-0.5">
              <div
                v-for="s in detail.seasons"
                :key="s.seasonNumber"
                class="px-3 py-2 rounded-lg border border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-800/40 text-xs shrink-0 min-w-[110px]"
              >
                <div class="font-semibold text-slate-800 dark:text-slate-100 truncate">{{ s.name }}</div>
                <div class="text-[11px] text-slate-400 mt-0.5">
                  {{ s.episodeCount }} 集 · {{ s.airDate ? s.airDate.slice(0, 4) : '待定' }}
                </div>
              </div>
            </div>
          </div>

          <!-- 盘搜 139 资源区块 -->
          <div ref="pansouSectionRef" class="space-y-2.5 pt-2 border-t border-slate-200/70 dark:border-slate-800">
            <div class="flex items-center justify-between gap-2">
              <h4 class="text-xs font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
                <Search class="w-3.5 h-3.5 text-blue-600" />
                <span>盘搜 139 移动云盘资源</span>
              </h4>
              <span v-if="pansouUsedKeyword && pansouSearched" class="text-[11px] text-slate-400 truncate">
                关键词：{{ pansouUsedKeyword }}
              </span>
            </div>

            <div
              v-if="pansouAvailable === false"
              class="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 flex items-center justify-between gap-3 text-xs text-slate-500 dark:text-slate-400"
            >
              <span>未配置 PanSou 盘搜服务，可点下方「手动填链接追更」或先去开启盘搜。</span>
              <button
                type="button"
                class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-200/80 dark:bg-slate-700 text-slate-700 dark:text-slate-200 font-semibold shrink-0 cursor-pointer"
                @click="closeDrawer(); router.push('/settings')"
              >
                <Settings class="w-3.5 h-3.5" />
                <span>去配置</span>
              </button>
            </div>

            <div v-else class="flex items-center gap-2">
              <input
                v-model="customKeyword"
                type="text"
                placeholder="输入检索关键词..."
                class="flex-1 px-3 py-2 rounded-xl text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100 focus:outline-none focus:border-blue-500"
                @keyup.enter="runPansouSearch(customKeyword)"
              />
              <button
                type="button"
                :disabled="searchingPansou"
                class="inline-flex items-center gap-1 px-3.5 py-2 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white transition-colors cursor-pointer shrink-0"
                @click="runPansouSearch(customKeyword === activeItem.title ? undefined : customKeyword)"
              >
                <RefreshCw v-if="searchingPansou" class="w-3.5 h-3.5 animate-spin" />
                <Search v-else class="w-3.5 h-3.5" />
                <span>{{ searchingPansou ? '搜索中' : '搜索' }}</span>
              </button>
            </div>

            <div
              v-if="pansouError"
              class="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/60 text-xs text-rose-600 dark:text-rose-300"
            >
              {{ pansouError }}
            </div>

            <div v-if="candidates.length > 0" class="space-y-2">
              <div
                v-for="(cand, idx) in candidates"
                :key="idx"
                class="p-2.5 sm:p-3 rounded-xl border border-slate-200/80 dark:border-slate-700/80 bg-white dark:bg-slate-800/60 hover:border-blue-400 dark:hover:border-blue-500 transition-colors flex items-center justify-between gap-2.5"
              >
                <div class="min-w-0 flex-1 space-y-1">
                  <div class="text-xs font-semibold text-slate-800 dark:text-slate-100 line-clamp-2">
                    {{ cand.title || activeItem.title }}
                  </div>
                  <div class="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                    <span v-if="cand.sizeFormatted">{{ cand.sizeFormatted }}</span>
                    <span v-if="cand.password" class="px-1.5 py-0.2 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 font-mono">
                      码: {{ cand.password }}
                    </span>
                    <span v-if="cand.datetime">{{ cand.datetime.slice(0, 10) }}</span>
                  </div>
                </div>
                <button
                  type="button"
                  class="px-3 py-1.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold shrink-0 cursor-pointer"
                  @click="goCreateTaskWithPrefill(cand)"
                >
                  选用追更
                </button>
              </div>
            </div>

            <div
              v-else-if="pansouSearched && !searchingPansou && !pansouError"
              class="p-3.5 rounded-xl border border-dashed border-slate-200 dark:border-slate-700 text-center text-xs text-slate-400"
            >
              未搜到匹配的 139 资源，可精简上方关键词重试，或点下方「手动填链接追更」。
            </div>
          </div>
        </div>

        <!-- 底部固定单手操作栏（符合移动端大拇指操作热区） -->
        <div class="shrink-0 px-4 sm:px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] border-t border-slate-100 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 flex items-center gap-2.5">
          <button
            type="button"
            class="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl text-xs font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition-colors cursor-pointer"
            @click="goCreateTaskWithPrefill()"
          >
            <ExternalLink class="w-3.5 h-3.5" />
            <span>手动填链接追更</span>
          </button>

          <button
            v-if="pansouAvailable !== false"
            type="button"
            :disabled="searchingPansou"
            class="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white shadow-sm shadow-blue-500/20 transition-colors cursor-pointer"
            @click="runPansouSearch()"
          >
            <RefreshCw v-if="searchingPansou" class="w-3.5 h-3.5 animate-spin" />
            <Search v-else class="w-3.5 h-3.5" />
            <span>{{ searchingPansou ? '正在盘搜...' : '一键盘搜 139 资源' }}</span>
          </button>
        </div>
      </div>
    </div>
  </teleport>
</template>

<style scoped>
@keyframes sheetSlideUp {
  from {
    transform: translateY(100%);
  }
  to {
    transform: translateY(0);
  }
}

@keyframes modalPopIn {
  from {
    opacity: 0;
    transform: scale(0.96) translateY(8px);
  }
  to {
    opacity: 1;
    transform: scale(1) translateY(0);
  }
}

.discover-modal-panel {
  animation: sheetSlideUp 0.24s cubic-bezier(0.16, 1, 0.3, 1);
}

@media (min-width: 768px) {
  .discover-modal-panel {
    animation: modalPopIn 0.18s ease-out;
  }
}
</style>
