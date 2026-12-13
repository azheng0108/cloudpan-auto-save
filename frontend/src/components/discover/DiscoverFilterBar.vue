<script setup lang="ts">
import { computed } from 'vue';
import { RotateCcw } from 'lucide-vue-next';
import type { DiscoverCategoryType, DiscoverGenreKey, DiscoverNetworkKey } from '../../api/discover';

export interface FilterState {
  type: DiscoverCategoryType;
  genre: DiscoverGenreKey;
  network: DiscoverNetworkKey;
  region: '' | 'cn' | 'jp' | 'kr' | 'west';
  year: string;
  minRating: '' | 6 | 7 | 8;
  sort: 'popular' | 'rating' | 'latest';
}

const props = defineProps<{
  modelValue: FilterState;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', val: FilterState): void;
  (e: 'reset'): void;
}>();

const currentYear = new Date().getFullYear();
const yearOptions = computed(() => {
  const list: string[] = [];
  for (let y = currentYear; y >= currentYear - 12; y -= 1) {
    list.push(String(y));
  }
  return list;
});

const regionLocked = computed(
  () =>
    props.modelValue.type === 'cn_tv' ||
    props.modelValue.type === 'guoman' ||
    props.modelValue.type === 'anime'
);

function patch<K extends keyof FilterState>(key: K, val: FilterState[K]) {
  emit('update:modelValue', {
    ...props.modelValue,
    [key]: val,
  });
}
</script>

<template>
  <div class="pt-2.5 border-t border-slate-200/70 dark:border-slate-800 space-y-2.5 text-xs">
    <!-- 地区行（国漫/日漫已固定地区时隐藏） -->
    <div v-if="!regionLocked" class="flex items-center gap-2 overflow-x-auto no-scrollbar">
      <span class="text-slate-400 dark:text-slate-500 font-semibold shrink-0 w-8">地区</span>
      <div class="flex items-center gap-1 shrink-0">
        <button
          v-for="opt in [
            { id: '', label: '全部地区' },
            { id: 'cn', label: '华语' },
            { id: 'jp', label: '日本' },
            { id: 'kr', label: '韩国' },
            { id: 'west', label: '欧美' },
          ]"
          :key="opt.id"
          type="button"
          class="px-2.5 py-1 rounded-lg transition-colors cursor-pointer whitespace-nowrap"
          :class="
            modelValue.region === opt.id
              ? 'bg-blue-600 text-white font-semibold'
              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
          "
          @click="patch('region', opt.id as FilterState['region'])"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <!-- 年份 + 评分 + 排序 + 重置 -->
    <div class="flex flex-wrap items-center justify-between gap-2.5">
      <div class="flex flex-wrap items-center gap-2.5">
        <label class="flex items-center gap-1.5">
          <span class="text-slate-400 dark:text-slate-500 font-semibold w-8">年份</span>
          <select
            :value="modelValue.year"
            class="px-2 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700 text-slate-700 dark:text-slate-200 focus:outline-none focus:border-blue-500"
            @change="patch('year', ($event.target as HTMLSelectElement).value)"
          >
            <option value="">全部年份</option>
            <option v-for="yr in yearOptions" :key="yr" :value="yr">{{ yr }}</option>
          </select>
        </label>

        <div class="flex items-center gap-1">
          <span class="text-slate-400 dark:text-slate-500 font-semibold mr-0.5">评分</span>
          <button
            v-for="r in [
              { val: '', label: '不限' },
              { val: 6, label: '6+' },
              { val: 7, label: '7+' },
              { val: 8, label: '8+' },
            ]"
            :key="String(r.val)"
            type="button"
            class="px-2 py-1 rounded-lg transition-colors cursor-pointer"
            :class="
              modelValue.minRating === r.val
                ? 'bg-amber-500 text-white font-semibold'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
            "
            @click="patch('minRating', r.val as FilterState['minRating'])"
          >
            {{ r.label }}
          </button>
        </div>

        <div class="flex items-center gap-1">
          <span class="text-slate-400 dark:text-slate-500 font-semibold mr-0.5">排序</span>
          <button
            v-for="s in [
              { id: 'popular', label: '最热' },
              { id: 'rating', label: '高分' },
              { id: 'latest', label: '最新' },
            ]"
            :key="s.id"
            type="button"
            class="px-2.5 py-1 rounded-lg transition-colors cursor-pointer"
            :class="
              modelValue.sort === s.id
                ? 'bg-indigo-600 text-white font-semibold'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-700'
            "
            @click="patch('sort', s.id as FilterState['sort'])"
          >
            {{ s.label }}
          </button>
        </div>
      </div>

      <button
        type="button"
        class="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
        @click="emit('reset')"
      >
        <RotateCcw class="w-3.5 h-3.5" />
        <span>重置条件</span>
      </button>
    </div>
  </div>
</template>
