<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
import { useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import {
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Play,
  Calendar,
  CheckCircle2,
  Clock,
  AlertTriangle,
  Compass,
  Tv,
} from 'lucide-vue-next';
import {
  discoverApi,
  buildPosterProxyUrl,
  type DiscoverCalendarResponse,
  type CalendarEpisodeItem,
  type DiscoverItem,
} from '../../api/discover';
import { taskApi } from '../../api/task';

const emit = defineEmits<{
  (e: 'select-item', item: DiscoverItem): void;
  (e: 'switch-feed'): void;
  (e: 'tmdb-missing'): void;
}>();

const router = useRouter();

const WEEKDAY_LABELS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

const loading = ref(false);
const errorMsg = ref('');
const weekAnchor = ref('');
const calendar = ref<DiscoverCalendarResponse | null>(null);
const executingKey = ref<Record<string, boolean>>({});
const choosingTaskKey = ref<string | null>(null);
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

function shiftYmd(ymd: string, deltaDays: number): string {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return '';
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

const totalWeekEpisodes = computed(() => {
  if (!calendar.value) return 0;
  return calendar.value.days.reduce((sum, d) => sum + d.items.length, 0);
});

async function loadCalendar(forceRefresh = false) {
  loading.value = true;
  errorMsg.value = '';
  try {
    const res = await discoverApi.getCalendar({
      week: weekAnchor.value || undefined,
      refresh: forceRefresh ? 1 : undefined,
    });
    calendar.value = res;
  } catch (err: any) {
    if (err?.code === 'TMDB_NOT_CONFIGURED') {
      emit('tmdb-missing');
      return;
    }
    errorMsg.value = err?.message || '加载追更日历失败';
  } finally {
    loading.value = false;
  }
}

function goPrevWeek() {
  if (!calendar.value) return;
  weekAnchor.value = shiftYmd(calendar.value.weekStart, -7);
  loadCalendar(false);
}

function goNextWeek() {
  if (!calendar.value) return;
  weekAnchor.value = shiftYmd(calendar.value.weekStart, 7);
  loadCalendar(false);
}

function goCurrentWeek() {
  weekAnchor.value = '';
  loadCalendar(false);
}

function formatEpCode(season: number, episode: number): string {
  return `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;
}

function epUniqueKey(ep: CalendarEpisodeItem): string {
  return `${ep.tmdbId}-${ep.season}-${ep.episode}`;
}

async function triggerExecute(ep: CalendarEpisodeItem, chosenTaskId?: number) {
  const ids = ep.taskIds || [];
  if (ids.length === 0) return;

  if (ids.length > 1 && chosenTaskId === undefined) {
    const key = epUniqueKey(ep);
    choosingTaskKey.value = choosingTaskKey.value === key ? null : key;
    return;
  }

  const targetId = chosenTaskId ?? ids[0];
  const key = epUniqueKey(ep);
  choosingTaskKey.value = null;
  executingKey.value[key] = true;

  try {
    await taskApi.executeTask(targetId);
    ElMessage.success(`已触发《${ep.title}》任务 #${targetId} 立即追更`);
    if (refreshTimer) clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      loadCalendar(true);
    }, 3000);
  } catch (err: any) {
    ElMessage.error(`触发失败: ${err?.message || '未知错误'}`);
  } finally {
    executingKey.value[key] = false;
  }
}

function openItemDetail(ep: CalendarEpisodeItem) {
  emit('select-item', {
    tmdbId: ep.tmdbId,
    mediaType: 'tv',
    title: ep.title,
    originalTitle: '',
    year: '',
    overview: '',
    rating: 0,
    voteCount: 0,
    posterPath: ep.posterPath,
    backdropPath: '',
    genreIds: [],
    originCountry: [],
    local: {
      state: 'tracking',
      taskIds: ep.taskIds,
    },
  });
}

onMounted(() => {
  loadCalendar(false);
});

onUnmounted(() => {
  if (refreshTimer) clearTimeout(refreshTimer);
});
</script>

<template>
  <div class="space-y-3 sm:space-y-4">
    <!-- 顶栏：周切换 + 刷新 -->
    <div class="settings-card !p-2.5 sm:!p-3.5 flex items-center justify-between gap-2">
      <div class="flex items-center gap-2 min-w-0">
        <div class="inline-flex items-center rounded-xl bg-slate-100 dark:bg-slate-800 p-0.5 sm:p-1 gap-0.5 shrink-0">
          <button
            type="button"
            :disabled="loading || !calendar"
            class="p-1.5 rounded-lg hover:bg-white dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-40 cursor-pointer"
            title="上一周"
            @click="goPrevWeek"
          >
            <ChevronLeft class="w-4 h-4" />
          </button>
          <button
            type="button"
            :disabled="loading"
            class="px-2.5 py-1 rounded-lg text-xs font-semibold hover:bg-white dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 cursor-pointer"
            @click="goCurrentWeek"
          >
            本周
          </button>
          <button
            type="button"
            :disabled="loading || !calendar"
            class="p-1.5 rounded-lg hover:bg-white dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 disabled:opacity-40 cursor-pointer"
            title="下一周"
            @click="goNextWeek"
          >
            <ChevronRight class="w-4 h-4" />
          </button>
        </div>

        <span v-if="calendar" class="text-[11px] sm:text-xs font-mono text-slate-500 dark:text-slate-400 truncate">
          {{ calendar.weekStart.slice(5) }} ~ {{ calendar.weekEnd.slice(5) }}
          <span class="ml-0.5 text-slate-400">({{ totalWeekEpisodes }}集)</span>
        </span>
      </div>

      <button
        type="button"
        :disabled="loading"
        title="刷新排期"
        class="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 cursor-pointer shrink-0"
        @click="loadCalendar(true)"
      >
        <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': loading }" />
        <span class="hidden sm:inline">刷新排期</span>
      </button>
    </div>

    <!-- 错误提示 -->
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
        class="px-3 py-1 rounded-lg bg-amber-600 text-white font-semibold cursor-pointer"
        @click="loadCalendar(true)"
      >
        重试
      </button>
    </div>

    <!-- 首次加载骨架 -->
    <div
      v-if="loading && !calendar"
      class="grid grid-cols-1 lg:grid-cols-7 gap-3"
    >
      <div
        v-for="n in 7"
        :key="n"
        class="p-3 rounded-xl bg-white dark:bg-slate-800/60 border border-slate-200/70 dark:border-slate-700/60 h-56 animate-pulse space-y-3"
      >
        <div class="h-4 bg-slate-200 dark:bg-slate-700 rounded w-1/2" />
        <div class="h-20 bg-slate-100 dark:bg-slate-800 rounded" />
      </div>
    </div>

    <!-- 无任何追更剧集时的引导空态 -->
    <div
      v-else-if="calendar && totalWeekEpisodes === 0 && calendar.unscheduled.length === 0"
      class="settings-card !py-14 flex flex-col items-center justify-center text-center gap-3"
    >
      <Calendar class="w-10 h-10 text-slate-400 opacity-60" />
      <div class="space-y-1">
        <p class="text-sm font-semibold text-slate-700 dark:text-slate-200">
          本周暂无在播的追更剧集排期
        </p>
        <p class="text-xs text-slate-400">
          关联了 TMDB 的活跃连载剧集会自动出现在日历中，也可以切换上下周查看其他日期
        </p>
      </div>
      <button
        type="button"
        class="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white cursor-pointer"
        @click="emit('switch-feed')"
      >
        <Compass class="w-4 h-4" />
        <span>去发现与榜单找片</span>
      </button>
    </div>

    <!-- 7 列周时间轴（桌面端 7 列等高，小屏无排期日期自动折叠为单行，拒绝空白刷屏） -->
    <div
      v-else-if="calendar"
      class="grid grid-cols-1 lg:grid-cols-7 gap-2 sm:gap-3 items-start"
    >
      <div
        v-for="(day, idx) in calendar.days"
        :key="day.date"
        class="rounded-xl border p-2.5 sm:p-3 transition-colors"
        :class="[
          day.items.length > 0 ? 'space-y-2.5 lg:min-h-[140px]' : 'lg:space-y-2.5 lg:min-h-[140px]',
          day.date === calendar.today
            ? 'bg-blue-50/50 dark:bg-blue-950/25 border-blue-300 dark:border-blue-800/80 shadow-xs'
            : 'bg-white dark:bg-slate-800/50 border-slate-200/80 dark:border-slate-700/70',
        ]"
      >
        <!-- 日期表头 -->
        <div
          class="flex items-center justify-between"
          :class="day.items.length > 0 ? 'pb-2 border-b border-slate-100 dark:border-slate-700/60' : 'lg:pb-2 lg:border-b lg:border-slate-100 lg:dark:border-slate-700/60'"
        >
          <div class="flex items-center gap-1.5">
            <span
              class="text-xs font-bold"
              :class="day.date === calendar.today ? 'text-blue-600 dark:text-blue-400' : 'text-slate-800 dark:text-slate-100'"
            >
              {{ WEEKDAY_LABELS[idx] }}
            </span>
            <span
              v-if="day.date === calendar.today"
              class="px-1.5 py-0.2 rounded text-[10px] font-bold bg-blue-600 text-white"
            >
              今天
            </span>
          </div>
          <div class="flex items-center gap-2">
            <span v-if="day.items.length === 0" class="lg:hidden text-[11px] text-slate-400 dark:text-slate-500">
              无排期
            </span>
            <span class="text-[11px] font-mono text-slate-400">{{ day.date.slice(5) }}</span>
          </div>
        </div>

        <!-- 当日无排期（仅桌面 7 列网格展示居中占位，小屏已在表头单行显示） -->
        <div v-if="day.items.length === 0" class="hidden lg:block py-6 text-center text-[11px] text-slate-400 dark:text-slate-500">
          无排期
        </div>

        <!-- 分集卡片 -->
        <div
          v-for="ep in day.items"
          :key="epUniqueKey(ep)"
          class="p-2.5 rounded-lg border bg-white dark:bg-slate-900/70 border-slate-200/70 dark:border-slate-700/80 space-y-2 shadow-2xs"
        >
          <div class="flex gap-2.5">
            <button
              type="button"
              class="w-11 aspect-[2/3] rounded-md overflow-hidden bg-slate-100 dark:bg-slate-800 shrink-0 cursor-pointer"
              @click="openItemDetail(ep)"
            >
              <img
                v-if="ep.posterPath"
                :src="buildPosterProxyUrl(ep.posterPath)"
                :alt="ep.title"
                loading="lazy"
                class="w-full h-full object-cover"
              />
              <div v-else class="w-full h-full flex items-center justify-center text-slate-400">
                <Tv class="w-4 h-4" />
              </div>
            </button>

            <div class="min-w-0 flex-1 space-y-1">
              <button
                type="button"
                class="text-xs font-bold text-slate-800 dark:text-slate-100 hover:text-blue-600 dark:hover:text-blue-400 line-clamp-1 text-left cursor-pointer"
                :title="ep.title"
                @click="openItemDetail(ep)"
              >
                {{ ep.title }}
              </button>
              <div class="text-[11px] font-mono font-semibold text-blue-600 dark:text-blue-400">
                {{ formatEpCode(ep.season, ep.episode) }}
              </div>
              <div v-if="ep.episodeName" class="text-[11px] text-slate-400 line-clamp-1" :title="ep.episodeName">
                {{ ep.episodeName }}
              </div>
            </div>
          </div>

          <div v-if="ep.dateShifted" class="text-[10px] text-indigo-500 dark:text-indigo-400">
            北美首播 ({{ ep.rawAirDate.slice(5) }}) · 国内次日
          </div>

          <div class="text-[11px] text-slate-500 dark:text-slate-400 flex items-center justify-between">
            <span>已转存 {{ ep.transferredCount }} / 本季已播 {{ ep.airedInSeason }}</span>
          </div>

          <!-- 状态胶囊 + 立即追更 -->
          <div class="flex items-center justify-between gap-1.5 pt-1 border-t border-slate-100 dark:border-slate-800">
            <span
              v-if="ep.syncState === 'upcoming'"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400"
            >
              <Clock class="w-3 h-3" />
              待播出
            </span>
            <span
              v-else-if="ep.syncState === 'likely_synced'"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400"
            >
              <CheckCircle2 class="w-3 h-3" />
              已同步 (推测)
            </span>
            <span
              v-else
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/50 text-amber-600 dark:text-amber-400"
            >
              <AlertTriangle class="w-3 h-3" />
              待同步
            </span>

            <button
              v-if="ep.syncState === 'pending'"
              type="button"
              :disabled="executingKey[epUniqueKey(ep)]"
              class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white cursor-pointer"
              @click="triggerExecute(ep)"
            >
              <RefreshCw v-if="executingKey[epUniqueKey(ep)]" class="w-3 h-3 animate-spin" />
              <Play v-else class="w-3 h-3 fill-current" />
              <span>立即追更</span>
            </button>
          </div>

          <!-- 同剧多任务选择 -->
          <div
            v-if="choosingTaskKey === epUniqueKey(ep) && ep.taskIds.length > 1"
            class="pt-1.5 flex flex-wrap items-center gap-1 text-[10px]"
          >
            <span class="text-slate-400">选择任务:</span>
            <button
              v-for="tid in ep.taskIds"
              :key="tid"
              type="button"
              class="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950 text-blue-600 dark:text-blue-300 border border-blue-200 dark:border-blue-800 cursor-pointer"
              @click="triggerExecute(ep, tid)"
            >
              #{{ tid }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- 底部附加信息：已完结/拉取失败提醒 + 纯云盘跳过统计 -->
    <div
      v-if="calendar && (calendar.unscheduled.length > 0 || calendar.skipped.noTmdb > 0)"
      class="settings-card !p-3.5 space-y-2 text-xs text-slate-600 dark:text-slate-300"
    >
      <div v-if="calendar.unscheduled.some((u) => u.reason === 'ended')" class="flex flex-wrap items-center gap-1.5">
        <span class="font-semibold text-slate-700 dark:text-slate-200">TMDB 已完结剧集（可在任务列表中核对标记完结）：</span>
        <button
          v-for="u in calendar.unscheduled.filter((x) => x.reason === 'ended')"
          :key="u.tmdbId"
          type="button"
          class="px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 dark:text-indigo-300 hover:underline cursor-pointer"
          @click="router.push({ path: '/tasks', query: { search: u.title } })"
        >
          《{{ u.title }}》
        </button>
      </div>

      <div v-if="calendar.unscheduled.some((u) => u.reason === 'fetch_failed')" class="flex flex-wrap items-center gap-1.5 text-amber-600 dark:text-amber-400">
        <span>以下剧集暂时无法拉取 TMDB 排期（可点击刷新重试）：</span>
        <span
          v-for="u in calendar.unscheduled.filter((x) => x.reason === 'fetch_failed')"
          :key="u.tmdbId"
          class="font-medium"
        >
          《{{ u.title }}》
        </span>
      </div>

      <div v-if="calendar.skipped.noTmdb > 0" class="text-[11px] text-slate-400">
        提示：另有 {{ calendar.skipped.noTmdb }} 个未关联 TMDB 的纯云盘同步任务不在播出日历中展示。
      </div>
    </div>
  </div>
</template>
