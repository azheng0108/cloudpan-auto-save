<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { Star, Tv, Film } from 'lucide-vue-next';
import {
  buildPosterProxyUrl,
  formatItemGenreTags,
  inferCategoryBadge,
  type DiscoverItem,
} from '../../api/discover';

const props = defineProps<{
  item: DiscoverItem;
}>();

const emit = defineEmits<{
  (e: 'select', item: DiscoverItem): void;
}>();

const imgError = ref(false);

watch(
  () => props.item.posterPath,
  () => {
    imgError.value = false;
  }
);

const posterUrl = computed(() => {
  if (!props.item.posterPath || imgError.value) return '';
  return buildPosterProxyUrl(props.item.posterPath);
});

const categoryLabel = computed(() => inferCategoryBadge(props.item));
const genreTags = computed(() => {
  if (props.item.genreLabels && props.item.genreLabels.length > 0) {
    return props.item.genreLabels.slice(0, 2);
  }
  return formatItemGenreTags(props.item.genreIds, 2);
});

const badgeInfo = computed(() => {
  const state = props.item.local?.state || 'none';
  if (state === 'tracking') {
    return {
      label: '追更中',
      cls: 'bg-blue-600/95 text-white border-blue-400/50',
    };
  }
  if (state === 'completed') {
    return {
      label: '已完结',
      cls: 'bg-emerald-600/95 text-white border-emerald-400/50',
    };
  }
  if (state === 'error') {
    return {
      label: '异常',
      cls: 'bg-rose-600/95 text-white border-rose-400/50',
    };
  }
  return null;
});
</script>

<template>
  <button
    type="button"
    class="group text-left rounded-xl overflow-hidden bg-white dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700/70 shadow-xs hover:shadow-md hover:border-blue-400/70 dark:hover:border-blue-500/60 transition-all duration-200 flex flex-col cursor-pointer focus:outline-none focus:ring-2 focus:ring-blue-500/40"
    @click="emit('select', item)"
  >
    <!-- 2:3 海报容器 -->
    <div class="relative w-full aspect-[2/3] bg-slate-100 dark:bg-slate-900 overflow-hidden">
      <img
        v-if="posterUrl"
        :src="posterUrl"
        :alt="item.title"
        loading="lazy"
        class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
        @error="imgError = true"
      />
      <div
        v-else
        class="w-full h-full flex flex-col items-center justify-center gap-1.5 text-slate-400 dark:text-slate-600 p-2.5 text-center"
      >
        <Tv v-if="item.mediaType === 'tv'" class="w-7 h-7 opacity-55" />
        <Film v-else class="w-7 h-7 opacity-55" />
        <span class="text-[11px] line-clamp-2 font-medium">{{ item.title }}</span>
      </div>

      <!-- 左上本地状态角标 -->
      <div
        v-if="badgeInfo"
        class="absolute top-1.5 left-1.5 sm:top-2 sm:left-2 px-1.5 sm:px-2 py-0.5 rounded text-[10px] sm:text-[11px] font-semibold border shadow-sm backdrop-blur-xs leading-tight"
        :class="badgeInfo.cls"
      >
        {{ badgeInfo.label }}
      </div>

      <!-- 右上评分角标 -->
      <div
        v-if="item.rating > 0"
        class="absolute top-1.5 right-1.5 sm:top-2 sm:right-2 px-1 sm:px-1.5 py-0.5 rounded bg-slate-900/80 text-amber-400 text-[10px] sm:text-[11px] font-bold flex items-center gap-0.5 backdrop-blur-xs leading-tight"
      >
        <Star class="w-2.5 h-2.5 sm:w-3 sm:h-3 fill-current" />
        <span>{{ item.rating.toFixed(1) }}</span>
      </div>

      <!-- 左下更新集数角标（豆瓣渠道专享，如“26集全”/“更新至14集”） -->
      <div
        v-if="item.episodesInfo"
        class="absolute bottom-1.5 left-1.5 sm:bottom-2 sm:left-2 px-1.5 py-0.5 rounded bg-black/75 text-emerald-300 text-[9px] sm:text-[10px] font-medium backdrop-blur-xs leading-tight max-w-[65%] truncate"
      >
        {{ item.episodesInfo }}
      </div>

      <!-- 右下分类角标（电影 / 剧集 / 国产剧 / 国漫 / 动漫 / 综艺 / 纪录） -->
      <div
        class="absolute bottom-1.5 right-1.5 sm:bottom-2 sm:right-2 px-1.5 py-0.5 rounded bg-slate-900/80 text-slate-100 text-[9px] sm:text-[10px] font-medium backdrop-blur-xs leading-tight"
      >
        {{ categoryLabel }}
      </div>
    </div>

    <!-- 标题、年份与类别标签 -->
    <div class="p-2 sm:p-2.5 flex-1 flex flex-col justify-between gap-1">
      <h4
        class="text-xs font-semibold text-slate-800 dark:text-slate-100 line-clamp-1 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors"
        :title="item.title"
      >
        {{ item.title }}
      </h4>
      <div class="flex items-center gap-1 text-[10px] sm:text-[11px] text-slate-400 dark:text-slate-500 truncate">
        <span class="shrink-0">{{ item.year || '待定' }}</span>
        <template v-if="genreTags.length > 0">
          <span class="opacity-60">·</span>
          <span class="truncate text-slate-500 dark:text-slate-400">{{ genreTags.join(' / ') }}</span>
        </template>
      </div>
    </div>
  </button>
</template>
