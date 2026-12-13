<script setup lang="ts">
import { ref, watch, onMounted } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Compass, Calendar, Settings, Sparkles } from 'lucide-vue-next';
import { type DiscoverItem } from '../api/discover';
import { pansouApi } from '../api/pansou';
import DiscoverFeed from '../components/discover/DiscoverFeed.vue';
import TrackingCalendar from '../components/discover/TrackingCalendar.vue';
import MediaDetailDrawer from '../components/discover/MediaDetailDrawer.vue';

const route = useRoute();
const router = useRouter();

const activeTab = ref<'feed' | 'calendar'>(
  route.query.tab === 'calendar' ? 'calendar' : 'feed'
);
const tmdbMissing = ref(false);
const pansouAvailable = ref<boolean | null>(null);

const drawerOpen = ref(false);
const selectedItem = ref<DiscoverItem | null>(null);

function switchTab(tab: 'feed' | 'calendar') {
  if (activeTab.value === tab) return;
  activeTab.value = tab;
  router.replace({
    path: '/discover',
    query: tab === 'calendar' ? { tab: 'calendar' } : { tab: 'feed' },
  });
}

function handleSelectItem(item: DiscoverItem) {
  selectedItem.value = item;
  drawerOpen.value = true;
}

watch(
  () => route.query.tab,
  (tab) => {
    if (tab === 'calendar') activeTab.value = 'calendar';
    else if (tab === 'feed') activeTab.value = 'feed';
  }
);

onMounted(async () => {
  try {
    const res = await pansouApi.checkHealth();
    pansouAvailable.value = Boolean(res?.connected);
  } catch {
    pansouAvailable.value = false;
  }
});
</script>

<template>
  <div class="space-y-3 sm:space-y-4 w-full pb-10 sm:pb-14 text-slate-800 dark:text-slate-100">
    <!-- 未配置 TMDB 密钥时的整页平滑引导 -->
    <div
      v-if="tmdbMissing"
      class="settings-card !p-6 sm:!p-10 flex flex-col items-center justify-center text-center gap-3.5 max-w-xl mx-auto my-4 sm:my-8"
    >
      <div class="w-14 h-14 rounded-2xl bg-blue-600/10 text-blue-600 dark:text-blue-400 flex items-center justify-center">
        <Sparkles class="w-7 h-7" />
      </div>
      <div class="space-y-1.5">
        <h3 class="text-base font-bold text-slate-900 dark:text-white">
          尚未配置 TMDB API 密钥
        </h3>
        <p class="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
          「影视发现」与「我的追更日历」依赖 TMDB 官方数据获取热门榜单、剧集分季与播出排期。配置完成后即可浏览海报墙并一键盘搜 139 资源创建追更。
        </p>
      </div>
      <button
        type="button"
        class="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white shadow-sm cursor-pointer"
        @click="router.push('/settings')"
      >
        <Settings class="w-4 h-4" />
        <span>前往系统设置配置 TMDB</span>
      </button>
    </div>

    <template v-else>
      <!-- 顶部主 Tab 切换（紧凑分段胶囊） -->
      <div class="inline-flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700/70 gap-1">
        <button
          type="button"
          class="inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer"
          :class="
            activeTab === 'feed'
              ? 'bg-blue-600 text-white shadow-xs'
              : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
          "
          @click="switchTab('feed')"
        >
          <Compass class="w-3.5 h-3.5 shrink-0" />
          <span>发现与榜单</span>
        </button>

        <button
          type="button"
          class="inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer"
          :class="
            activeTab === 'calendar'
              ? 'bg-blue-600 text-white shadow-xs'
              : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
          "
          @click="switchTab('calendar')"
        >
          <Calendar class="w-3.5 h-3.5 shrink-0" />
          <span>我的追更日历</span>
        </button>
      </div>

      <!-- Tab 1：发现与榜单 -->
      <DiscoverFeed
        v-if="activeTab === 'feed'"
        @select-item="handleSelectItem"
        @tmdb-missing="tmdbMissing = true"
      />

      <!-- Tab 2：我的追更日历 -->
      <TrackingCalendar
        v-else
        @select-item="handleSelectItem"
        @switch-feed="switchTab('feed')"
        @tmdb-missing="tmdbMissing = true"
      />
    </template>

    <!-- 右侧影视详情与盘搜抽屉 -->
    <MediaDetailDrawer
      v-model="drawerOpen"
      :seed-item="selectedItem"
      :pansou-available="pansouAvailable"
    />
  </div>
</template>
