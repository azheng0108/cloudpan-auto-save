<script setup lang="ts">
import { ref, computed, onMounted, reactive, nextTick, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { taskApi, type TaskItem } from '../api/task';
import { accountApi, type AccountItem } from '../api/account';
import { channelApi, type TmdbCandidateItem } from '../api/channel';
import { pansouApi, type PansouResourceItem } from '../api/pansou';
import { settingsApi } from '../api/settings';
import FolderTreeSelector from '../components/FolderTreeSelector.vue';
import { ElMessage } from 'element-plus';
import {
  Film,
  Tv,
  Folder,
  Plus,
  Play,
  RotateCcw,
  Trash2,
  Edit3,
  Search,
  ExternalLink,
  Layers,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  Clock,
  HardDrive,
  Copy,
  Check,
  X,
  ShieldCheck,
  RefreshCw,
  Sliders,
  ChevronDown,
  ChevronUp,
  Inbox,
  ArrowRight
} from 'lucide-vue-next';

// ================= 基础状态 =================
const route = useRoute();
const router = useRouter();
const loading = ref(false);
const tasks = ref<TaskItem[]>([]);
const accounts = ref<AccountItem[]>([]);
const filterStatus = ref<'all' | 'pending' | 'completed' | 'failed'>('all');
const searchQuery = ref('');
const executingMap = ref<Record<number, boolean>>({});

// 全局暂存区配置与默认 TMDB 开关（统一入口）
const stagingFolderId = ref('');
const stagingFolderName = ref('临时存放');
const defaultEnableTmdb = ref(true);
const showFolderSelector = ref(false);
const resolvingShareCode = ref(false);
const lastResolvedCode = ref('');

const selectedAccount = computed(() =>
  accounts.value.find((acc) => String(acc.id) === String(form.accountId)) || null
);
const hasAvailableAccount = computed(() =>
  Boolean(selectedAccount.value && selectedAccount.value.isActive !== false)
);

function normalizeFolderPath(p?: string): string {
  return String(p || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .join('/');
}

function isStagingFolderSelection(folderId?: string, folderName?: string): boolean {
  const normId = String(folderId || '').trim();
  const globalId = String(stagingFolderId.value || '').trim();
  if (globalId && globalId !== '/' && globalId !== '-11' && normId && normId === globalId) {
    return true;
  }
  const normPath = normalizeFolderPath(folderName);
  const normStagingPath = normalizeFolderPath(stagingFolderName.value);
  if (normStagingPath && normPath && (normPath === normStagingPath || normPath.startsWith(`${normStagingPath}/`))) {
    return true;
  }
  if (normPath && /暂存/.test(normPath)) {
    return true;
  }
  return false;
}

const isPureSyncTargetingStaging = computed(() =>
  !form.enableTaskScraper && hasAvailableAccount.value && isStagingFolderSelection(form.realFolderId, form.realFolderName)
);

// ================= 页面内联表单控制（零弹窗：直接在页面流中展开与编辑） =================
const showForm = ref(false);
const isEditing = ref(false);
const submitting = ref(false);
const formContainerRef = ref<HTMLElement | null>(null);

// 原位删除与重置确认状态（零弹窗：卡片就地确认）
const deletingTaskId = ref<number | null>(null);
const deleteCloudFiles = ref(false);
const resettingTaskId = ref<number | null>(null);

// 表单响应式数据
const form = reactive({
  id: 0,
  accountId: '' as number | string,
  shareLink: '',
  accessCode: '',
  resourceName: '',
  realFolderId: '',
  realFolderName: '',
  totalEpisodes: '' as number | string,
  currentEpisodes: 0,
  status: 'pending' as 'pending' | 'processing' | 'completed' | 'failed',
  enableCron: true,
  cronPreset: '2h',
  cronExpression: '0 */2 * * *',
  tmdbId: '',
  videoType: 'tv' as 'tv' | 'movie',
  enableTaskScraper: true,
  posterPath: '',
  remark: '',
});

// TMDB 智能检索状态
const tmdbSearching = ref(false);
const tmdbCandidates = ref<TmdbCandidateItem[]>([]);
const selectedCandidate = ref<TmdbCandidateItem | null>(null);

// PanSou 盘搜 139 资源检索状态
const activeAddMode = ref<'link' | 'search'>('link');
const showPansouSearch = ref(false);
const pansouKeyword = ref('');
const pansouSearching = ref(false);
const pansouCandidates = ref<PansouResourceItem[]>([]);
const pansouError = ref('');
const hasSearched = ref(false);
const lastSearchedKeyword = ref('');

const showCustomCron = ref(false);

// ================= 统计指标 =================
const stats = computed(() => {
  const total = tasks.value.length;
  const running = tasks.value.filter(
    (t) => t.status === 'pending' || t.status === 'processing' || (t.status as string) === 'running'
  ).length;
  const completed = tasks.value.filter((t) => t.status === 'completed').length;
  const failed = tasks.value.filter((t) => t.status === 'failed' || (t.lastError && t.lastError.trim().length > 0)).length;
  return { total, running, completed, failed };
});

// ================= 过滤后的列表 =================
const filteredTasks = computed(() => {
  return tasks.value.filter((task) => {
    // 状态过滤
    if (filterStatus.value === 'pending') {
      if (task.status !== 'pending' && task.status !== 'processing' && (task.status as string) !== 'running') {
        return false;
      }
    } else if (filterStatus.value === 'completed') {
      if (task.status !== 'completed') return false;
    } else if (filterStatus.value === 'failed') {
      if (task.status !== 'failed' && (!task.lastError || !task.lastError.trim())) return false;
    }

    // 关键词搜索
    if (searchQuery.value.trim()) {
      const q = searchQuery.value.trim().toLowerCase();
      const matchName = (task.resourceName || '').toLowerCase().includes(q);
      const matchRemark = (task.remark || '').toLowerCase().includes(q);
      const matchFolder = (task.realFolderName || '').toLowerCase().includes(q);
      const matchAccount = (task.account?.username || '').toLowerCase().includes(q);
      const matchTmdb = String(task.tmdbId || '').toLowerCase().includes(q);
      if (!matchName && !matchRemark && !matchFolder && !matchAccount && !matchTmdb) {
        return false;
      }
    }

    return true;
  });
});

// ================= 数据加载 =================
async function loadAccounts() {
  try {
    const list = await accountApi.getAccounts();
    accounts.value = list || [];
    if (accounts.value.length > 0 && !form.accountId) {
      form.accountId = accounts.value[0].id;
    }
  } catch (err: any) {
    ElMessage.error(`加载账号列表失败: ${err.message || '网络错误'}`);
  }
}

async function loadTasks() {
  loading.value = true;
  try {
    const list = await taskApi.getTasks();
    tasks.value = list || [];
  } catch (err: any) {
    ElMessage.error(`获取追更任务列表失败: ${err.message || '网络错误'}`);
  } finally {
    loading.value = false;
  }
}

async function loadGlobalConfig() {
  try {
    const [res, settings] = await Promise.all([
      channelApi.getGlobalConfig().catch(() => null),
      settingsApi.getSettings().catch(() => null),
    ]);
    if (res) {
      if (res.stagingFolderId) stagingFolderId.value = res.stagingFolderId;
      if (res.stagingFolderName) stagingFolderName.value = res.stagingFolderName;
    }
    if (settings?.task && settings.task.defaultEnableTmdb !== undefined) {
      defaultEnableTmdb.value = settings.task.defaultEnableTmdb !== false;
    }
  } catch (err: any) {
    console.warn('获取全局暂存区配置失败，回退默认值:', err.message);
  }
}

function toggleTaskTmdb(enabled: boolean) {
  form.enableTaskScraper = enabled;
  if (!enabled) {
    clearCandidate();
    tmdbCandidates.value = [];
    if (!hasAvailableAccount.value) {
      form.realFolderId = '';
      form.realFolderName = '';
    } else if (!isEditing.value && (!form.realFolderId || (stagingFolderId.value && form.realFolderId === stagingFolderId.value))) {
      form.realFolderId = '/';
      form.realFolderName = '根目录 (/)';
    }
  } else {
    if (!hasAvailableAccount.value) {
      form.realFolderId = '';
      form.realFolderName = '';
    } else if (!isEditing.value && (!form.realFolderId || form.realFolderId === '/') && stagingFolderId.value) {
      form.realFolderId = stagingFolderId.value;
      form.realFolderName = stagingFolderName.value || '临时存放';
    }
  }
}

function handleFolderSelected(folder: { id: string; name: string }) {
  const normalizedId = folder.id === '-11' ? '/' : (folder.id || '/');
  const normalizedName = folder.name || '根目录 (/)';
  if (!form.enableTaskScraper && isStagingFolderSelection(normalizedId, normalizedName)) {
    ElMessage.warning(
      `纯云盘同步模式禁止保存到整理暂存区（${stagingFolderName.value || normalizedName}），否则会被自动定时整理接管，请改选其他目录`
    );
    return;
  }
  form.realFolderId = normalizedId;
  form.realFolderName = normalizedName;
}

function applyRoutePrefillIfNeeded() {
  const q = route.query;
  if (!q || Object.keys(q).length === 0) return;

  if (q.search && typeof q.search === 'string') {
    searchQuery.value = q.search.trim();
    router.replace({ path: '/tasks' });
    return;
  }

  if (q.create !== '1') return;

  openInlineAddForm();
  const useTmdbPrefill = q.enableTmdb !== '0';
  toggleTaskTmdb(useTmdbPrefill);

  const tmdbId = typeof q.tmdbId === 'string' ? q.tmdbId.trim() : '';
  const videoType = q.videoType === 'movie' ? 'movie' : 'tv';
  const title = typeof q.title === 'string' ? q.title.trim() : '';
  const year = typeof q.year === 'string' ? q.year.trim() : '';
  const posterPath = typeof q.posterPath === 'string' ? q.posterPath.trim() : '';
  const totalEpisodes = Number(q.totalEpisodes) || 0;
  const shareUrl = typeof q.shareUrl === 'string' ? q.shareUrl.trim() : '';
  const accessCode = typeof q.accessCode === 'string' ? q.accessCode.trim() : '';

  form.videoType = videoType;
  form.enableTaskScraper = useTmdbPrefill;
  if (title) form.resourceName = title;
  if (tmdbId) form.tmdbId = tmdbId;
  if (posterPath) form.posterPath = posterPath;
  if (totalEpisodes > 0 && videoType === 'tv') {
    form.totalEpisodes = totalEpisodes;
  }

  if (tmdbId && title) {
    selectedCandidate.value = {
      id: Number(tmdbId) || 0,
      tmdbId: Number(tmdbId) || 0,
      title,
      chineseTitle: title,
      mediaType: videoType,
      posterPath,
      year,
    };
  }

  if (shareUrl) {
    form.shareLink = shareUrl;
  }
  if (accessCode) {
    form.accessCode = accessCode;
  }

  if (shareUrl && extractShareCode(shareUrl)) {
    resolveShareCodeInput(shareUrl);
  }

  router.replace({ path: '/tasks' });
}

onMounted(async () => {
  await Promise.all([loadAccounts(), loadTasks(), loadGlobalConfig()]);
  applyRoutePrefillIfNeeded();
});

watch(
  () => route.query,
  (q) => {
    if (q && (q.create === '1' || q.search)) {
      applyRoutePrefillIfNeeded();
    }
  }
);

/**
 * 影视标题规范化提纯清洗工具：
 * 剥离外层修饰、防封干扰、规格词汇、更新状态与集数，提取纯净片名、年份与集数
 */
function cleanResourceTitle(raw?: string): { title: string; year: string; episode: number } {
  if (!raw) return { title: '', year: '', episode: 0 };
  let s = String(raw).trim();
  let extractedYear = '';
  let extractedEpisode = 0;

  // 1. 如果整体被外层括号包裹，如【遮天】，先解构
  s = s.replace(/^[【\[（\(]([^【】\[\]（）()]+)[】\]）\)]$/, '$1').trim();

  // 2. 剥离前缀宣传标签，如【4K国漫】、【最新更新】、[1080P]、[国漫] 等
  while (/^[【\[（\(][^】\]）\)]+[】\]）\)]\s*/.test(s)) {
    const next = s.replace(/^[【\[（\(][^】\]）\)]+[】\]）\)]\s*/, '').trim();
    if (next) s = next;
    else break;
  }

  // 3. 提取集数 (更新到166集 / 更至18集 / 全36集 / 第20集 / 166集)
  const epMatch = s.match(/(?:更新[到至]|更[到至]|连载[到至]|全|第)\s*(\d+)\s*[集话期]/i) || s.match(/(\d+)\s*[集话期]/i);
  if (epMatch) {
    const num = parseInt(epMatch[1], 10);
    if (!isNaN(num) && num > 0 && num < 5000) {
      extractedEpisode = num;
    }
  }

  // 4. 提取括号中的年份 (如 "(2023)", "（2023）", "[2024]")
  const parenYearMatch = s.match(/[\(\[（【]\s*(19\d\d|20[0-3]\d)\s*[\)\]）】]/);
  if (parenYearMatch) {
    extractedYear = parenYearMatch[1];
    s = s.replace(/[\(\[（【]\s*(19\d\d|20[0-3]\d)\s*[\)\]）】]/g, ' ');
  }

  // 5. 剥离更新状态、集数后缀与引流宣传
  s = s.replace(/(?:[._\-\s/]+)?(?:更新[到至中]|更[到至]|连载[到至中]|完结|已完结|全\s*\d+\s*[集话期全]|第\s*\d+\s*[集话期全]|每周[一二三四五六日天周]?\s*更[新]?|持续更新|139网盘|移动云盘|夸克网盘|夸克|百度网盘|百度云|阿里网盘|阿里云盘|天翼云盘|迅雷网盘|关注[^\s._\-]+|防封[^\s._\-]*|未删减[^\s._\-]*|内封字幕|官方原盘|4K超清|HDR版本).*/i, '');

  // 6. 剥离技术规格词与画质
  s = s.replace(/\b(?:4K|2160[pi]?|1080[pi]?|720[pi]?|480[pi]?|HD|BD|UHD|HDR\d*|DV|WEB-?DL|WEBRip|BDRip|Remux|HEVC|H\.?26[45]|x26[45]|60fps|120fps|60帧|120帧|高码率|无损|自压|S\d+(?:E\d+)?|EP?\d+)\b/gi, ' ');
  s = s.replace(/(?:[._\-\s]+)?(?:4K超清|超清4K|1080P超清|蓝光|高码率|60帧|120帧|国漫|动漫|连续剧|电影)[\s._\-]*/gi, ' ');

  // 7. 提取并清理点号/空格分隔的年份 (如 "白夜破晓.2024" -> "白夜破晓", 但保留纯片名如 "1917")
  const dotYearMatch = s.match(/(?<=[\u4e00-\u9fffA-Za-z])[._\-\s]+(19\d\d|20[0-3]\d)(?=[._\-\s]|$)/);
  if (dotYearMatch) {
    if (!extractedYear) extractedYear = dotYearMatch[1];
    s = s.replace(/(?<=[\u4e00-\u9fffA-Za-z])[._\-\s]+(19\d\d|20[0-3]\d)(?=[._\-\s]|$)/g, ' ');
  }

  // 8. 剥离末尾残留的括号标签，如 [1080P/60帧]
  s = s.replace(/[\(\[（【][^）\]）】]*[）\]）】]$/g, ' ');

  // 9. 汉字间防封混淆字符处理
  s = s.replace(/([\u4e00-\u9fff])\s*[丨|｜/\\丿丶•·~～]\s*([\u4e00-\u9fff])/g, '$1$2');
  s = s.replace(/([\u4e00-\u9fff])\s*[丨|｜/\\丿丶•·~～]\s*([\u4e00-\u9fff])/g, '$1$2');
  s = s.replace(/[丨|｜丶]/g, '');

  // 10. 首尾符号清理与空格压缩
  s = s.replace(/^[^a-zA-Z0-9\u4e00-\u9fff]+|[^a-zA-Z0-9\u4e00-\u9fff]+$/g, '').replace(/\s+/g, ' ').trim();

  // 11. 停用词校验 (若纯为画质或修饰词则返回空，等用户手动填写)
  if (/^(?:4k|1080p|720p|hd|bd|web-?dl|hdr|全集|合集|短剧|电影|动漫|国漫|原盘|自压|修复|重制|精选|典藏|无损|更新|连载)$/i.test(s)) {
    s = '';
  }

  return { title: s, year: extractedYear, episode: extractedEpisode };
}

// ================= 智能链接与口令解析 =================
function extractShareCode(val?: string): string {
  if (!val) return '';
  const match = val.match(/\/\*\s*([A-Za-z0-9_-]{4,32})\s*[:：]\//);
  return match ? match[1] : '';
}

async function resolveShareCodeInput(rawText: string, force: boolean = false) {
  const code = extractShareCode(rawText);
  if (!code) return;
  if (resolvingShareCode.value) return;
  if (!force && lastResolvedCode.value === code) return;

  resolvingShareCode.value = true;
  try {
    const res = await taskApi.resolveShareCode({
      accountId: form.accountId || undefined,
      text: rawText,
    });
    if (res && res.linkID) {
      lastResolvedCode.value = code;
      form.shareLink = res.url || `https://yun.139.com/shareweb/#/w/i/${res.linkID}`;
      if (res.passwd && !form.accessCode) {
        form.accessCode = res.passwd.trim();
      }
      const rawName = (res.lkName || res.firstFileName || '').trim();
      if (rawName && (!form.resourceName || !form.resourceName.trim())) {
        const { title: cleanTitle, year } = cleanResourceTitle(rawName);
        const finalTitle = cleanTitle || rawName;
        form.resourceName = finalTitle;
        if (form.enableTaskScraper) {
          searchTmdbCandidates({ queryOverride: finalTitle, yearOverride: year });
        }
      }
      ElMessage.success(`已识别 139 口令「/*${code}:/」→ 《${rawName || res.linkID}》`);
    }
  } catch (err: any) {
    ElMessage.warning(`139 口令自动解析失败：${err.message || '请检查账号登录状态或口令有效性'}`);
  } finally {
    resolvingShareCode.value = false;
  }
}

function handleShareLinkInput(val: string) {
  if (!val) return;
  // 智能识别 139 分享链接、口令（/*xxx:/）与提取码（兼容完整分享文案）
  const urlMatch = val.match(/(https?:\/\/(?:caiyun|yun)\.139\.com\/\S+)/i);
  const codeMatch = val.match(/(?:提取码|访问码|密码|提取|pwd|code)[:：\s]*([a-zA-Z0-9]{4,8})/i);
  const linkCode = extractShareCode(val);

  if (codeMatch && !form.accessCode) {
    form.accessCode = codeMatch[1].trim();
    ElMessage.success('已自动解析提取码: ' + form.accessCode);
  }

  if (urlMatch) {
    form.shareLink = urlMatch[1].replace(/[，,。！\s]+$/, '');
  } else if (linkCode) {
    form.shareLink = `/*${linkCode}:/`;
    resolveShareCodeInput(val);
    return;
  }

  // 若尚未填写影视剧名称，尝试从分享文案前半截智能提取规范片名
  if (!form.resourceName || !form.resourceName.trim()) {
    const textWithoutUrl = val
      .replace(/(https?:\/\/\S+)/gi, '')
      .replace(/\/\*\s*[A-Za-z0-9_-]{4,32}\s*[:：]\//g, '')
      .replace(/(?:提取码|访问码|密码|提取|pwd|code)[:：\s]*[a-zA-Z0-9]{4,8}/gi, '');
    const { title: cleanTitle, year } = cleanResourceTitle(textWithoutUrl);
    if (cleanTitle) {
      form.resourceName = cleanTitle;
      if (form.enableTaskScraper) {
        searchTmdbCandidates({ queryOverride: cleanTitle, yearOverride: year });
      }
    }
  }
}


function handleShareLinkBlur() {
  const val = (form.shareLink || '').trim();
  if (!val) return;
  // 若输入是 139 口令（/*xxx:/），自动触发解析，不误判为片名
  if (extractShareCode(val)) {
    resolveShareCodeInput(val);
    return;
  }
  // 若输入不包含网址特征（http 或 139.com），而明显是中文影视剧名（如 "仙逆"、"凡人修仙传"）
  const isUrl = /^https?:\/\//i.test(val) || /(?:caiyun|yun)\.139\.com/i.test(val);
  if (!isUrl) {
    const { title: cleanTitle, year } = cleanResourceTitle(val);
    const candidateTitle = cleanTitle || val;
    // 如果剧名为空或与输入一致，智能挪入剧名输入框
    if (!form.resourceName || form.resourceName === candidateTitle) {
      form.resourceName = candidateTitle;
      form.shareLink = '';
      ElMessage.info(`检测到输入内容为片名「${candidateTitle}」，已自动移至影视名称栏`);
      if (form.enableTaskScraper) {
        searchTmdbCandidates({ queryOverride: candidateTitle, yearOverride: year });
      }
    }
  }
}

async function handlePasteShareLink() {
  try {
    const text = await navigator.clipboard.readText();
    if (text) {
      handleShareLinkInput(text);
      ElMessage.success('已从剪贴板读取分享文案');
    }
  } catch {
    ElMessage.warning('未能读取剪贴板，请手动粘贴');
  }
}

// ================= TMDB 检索与绑定 =================
async function searchTmdbCandidates(opts?: { queryOverride?: string; yearOverride?: string } | Event) {
  const options = (opts && typeof opts === 'object' && 'queryOverride' in opts) ? (opts as { queryOverride?: string; yearOverride?: string }) : undefined;
  const rawQuery = options?.queryOverride !== undefined ? options.queryOverride : form.resourceName;
  const { title: cleanTitle, year: cleanYear, episode } = cleanResourceTitle(rawQuery);
  const query = (cleanTitle || rawQuery || '').trim();

  if (!query) {
    ElMessage.warning('未能识别出有效片名，请手动填写规范片名（例如：遮天 / 仙逆）');
    return;
  }

  // 自动将清洗后的规范片名同步回填输入框，杜绝脏文本污染
  if (cleanTitle && form.resourceName !== cleanTitle) {
    form.resourceName = cleanTitle;
  }
  // 若提取到了有效集数且当前总集数目标为 0 或未填，自动联动赋值

  const searchYear = options?.yearOverride || cleanYear || '';

  tmdbSearching.value = true;
  try {
    const list = await channelApi.searchCandidates({
      title: query,
      year: searchYear || undefined,
      mediaType: 'multi',
    });
    tmdbCandidates.value = Array.isArray(list) ? list : [];
    if (tmdbCandidates.value.length === 0) {
      ElMessage.info('未在 TMDB 找到相关作品，可精简片名或手动尝试英文/原名检索');
    }
  } catch (err: any) {
    ElMessage.error('TMDB 检索失败: ' + (err.message || '网络异常'));
  } finally {
    tmdbSearching.value = false;
  }
}

function selectCandidate(item: TmdbCandidateItem) {
  selectedCandidate.value = item;
  form.tmdbId = String(item.tmdbId || item.id || '');
  form.videoType = item.mediaType === 'movie' ? 'movie' : 'tv';
  const cleanTitle = item.chineseTitle || item.name || item.title || form.resourceName;
  form.resourceName = cleanTitle;
  form.posterPath = item.posterPath || '';
  form.enableTaskScraper = true;
  const yearText = item.year ? ` (${item.year})` : '';
  ElMessage.success(`已锁定 TMDB 权威信息: 《${cleanTitle}》${yearText} (ID: ${form.tmdbId})`);
}

function clearCandidate() {
  selectedCandidate.value = null;
  form.tmdbId = '';
  form.posterPath = '';
}

function handleResourceNameInput() {
  if (selectedCandidate.value) {
    const bound = (selectedCandidate.value.chineseTitle || selectedCandidate.value.title || '').trim();
    if (form.resourceName.trim() !== bound) {
      clearCandidate();
    }
  } else if (form.tmdbId) {
    clearCandidate();
  }
  // 片名变更时重置陈旧候选结果，杜绝显示跨作品陈旧候选列表
  if (tmdbCandidates.value.length > 0) {
    tmdbCandidates.value = [];
  }
}

// ================= 盘搜 (fish2018/pansou) 资源快搜逻辑 =================
function formatFriendlyPansouError(rawErr: any): string {
  const msg = String(rawErr?.message || rawErr || '');
  if (/ECONNREFUSED/i.test(msg)) {
    return '未能连接到本地盘搜服务（127.0.0.1:8888 端口未响应）。若您尚未在本地部署 PanSou 容器/服务，建议直接切换到「已有链接」模式手动粘贴；若已部署，请检查服务是否处于运行状态。';
  }
  if (/ETIMEDOUT|timeout/i.test(msg)) {
    return '盘搜服务请求超时，可能是网络缓慢或上游搜索源延迟过高，请稍后重试或直接填入链接。';
  }
  if (/ENOTFOUND/i.test(msg)) {
    return '无法解析盘搜服务主机地址，请前往「系统设置」核对服务地址配置。';
  }
  if (/401|403/i.test(msg)) {
    return '盘搜服务身份校验失败，请检查系统设置中的 API Key 访问密钥是否正确。';
  }
  return msg;
}

function switchToSearchMode() {
  activeAddMode.value = 'search';
  if (!pansouKeyword.value && form.resourceName) {
    pansouKeyword.value = form.resourceName.trim();
  }
  if (pansouKeyword.value && (!hasSearched.value || lastSearchedKeyword.value !== pansouKeyword.value)) {
    handlePansouSearch(false);
  }
}

function handlePansouFromTitle() {
  if (form.resourceName && form.resourceName.trim()) {
    pansouKeyword.value = form.resourceName.trim();
  }
  switchToSearchMode();
}

function togglePansouSearch() {
  showPansouSearch.value = !showPansouSearch.value;
  if (showPansouSearch.value) {
    if (!pansouKeyword.value && form.resourceName) {
      pansouKeyword.value = form.resourceName.trim();
    }
    if (pansouKeyword.value && !hasSearched.value) {
      handlePansouSearch(false);
    }
  }
}

async function handlePansouSearch(refresh: boolean = false) {
  const kw = pansouKeyword.value.trim();
  if (!kw) {
    ElMessage.warning('请输入搜索关键词');
    return;
  }

  pansouSearching.value = true;
  pansouError.value = '';
  try {
    const list = await pansouApi.search(kw, { refresh });
    pansouCandidates.value = Array.isArray(list) ? list : [];
    hasSearched.value = true;
    lastSearchedKeyword.value = kw;
    if (pansouCandidates.value.length === 0) {
      ElMessage.info(`未检索到与「${kw}」相关的 139 移动云盘资源`);
    } else {
      ElMessage.success(`成功召回 ${pansouCandidates.value.length} 个 139 移动云盘有效资源`);
    }
  } catch (err: any) {
    const friendly = formatFriendlyPansouError(err);
    pansouError.value = friendly;
    if (!/ECONNREFUSED/i.test(String(err?.message || ''))) {
      ElMessage.warning(friendly);
    }
  } finally {
    pansouSearching.value = false;
  }
}

async function checkPansouStatus() {
  try {
    const health = await pansouApi.checkHealth();
    if (health && health.connected) {
      pansouError.value = '';
      ElMessage.success(health.message || '盘搜服务连接正常');
      if (pansouKeyword.value) {
        handlePansouSearch(false);
      }
    } else {
      pansouError.value = health?.message || '服务连通性检测失败';
      ElMessage.warning(pansouError.value);
    }
  } catch (err: any) {
    pansouError.value = formatFriendlyPansouError(err);
    ElMessage.error(pansouError.value);
  }
}

function applyPansouCandidate(item: PansouResourceItem) {
  form.shareLink = item.link || item.url || '';
  if (item.password) {
    form.accessCode = item.password.trim();
  }

  const { title: cleanTitle, year } = cleanResourceTitle(item.title);
  const targetTitle = cleanTitle || form.resourceName || '';
  if (targetTitle) {
    form.resourceName = targetTitle;
    if (form.enableTaskScraper) {
      searchTmdbCandidates({ queryOverride: targetTitle, yearOverride: year });
    }
  }

  // 选用资源后，平滑切回「已有链接」确认表单
  activeAddMode.value = 'link';
  showPansouSearch.value = false;
  ElMessage.success(`已选用《${targetTitle || '该资源'}》，已自动填入 139 分享链接与提取码，请确认后创建追更！`);
}

function handleCronPresetChange(preset: string) {
  form.cronPreset = preset;
  switch (preset) {
    case '30m':
      form.cronExpression = '*/30 * * * *';
      break;
    case '2h':
      form.cronExpression = '0 */2 * * *';
      break;
    case '6h':
      form.cronExpression = '0 */6 * * *';
      break;
    case '1d':
      form.cronExpression = '0 3 * * *';
      break;
    default:
      break;
  }
}

function formatCron(cron?: string): string {
  if (!cron) return '未启用定时';
  if (cron === '*/30 * * * *') return '每 30 分钟轮询';
  if (cron === '0 */2 * * *') return '每 2 小时轮询';
  if (cron === '0 */6 * * *') return '每 6 小时轮询';
  if (cron === '0 3 * * *') return '每天 03:00 轮询';
  if (cron === '*/15 * * * *') return '每 15 分钟轮询';
  if (cron === '0 * * * *') return '每 1 小时轮询';
  return cron;
}


// ================= 打开与折叠内联表单 =================
function openInlineAddForm() {
  isEditing.value = false;
  selectedCandidate.value = null;
  tmdbCandidates.value = [];
  showCustomCron.value = false;
  showPansouSearch.value = false;
  pansouCandidates.value = [];
  pansouError.value = "";
  hasSearched.value = false;
  resolvingShareCode.value = false;
  lastResolvedCode.value = '';

  const initEnableTmdb = defaultEnableTmdb.value;
  const firstActiveAcc = accounts.value.find((a) => a.isActive !== false) || accounts.value[0];
  const hasReadyAcc = Boolean(firstActiveAcc && firstActiveAcc.isActive !== false);
  Object.assign(form, {
    id: 0,
    accountId: firstActiveAcc ? firstActiveAcc.id : '',
    shareLink: '',
    accessCode: '',
    resourceName: '',
    realFolderId: hasReadyAcc ? (initEnableTmdb ? (stagingFolderId.value || '/') : '/') : '',
    realFolderName: hasReadyAcc ? (initEnableTmdb ? (stagingFolderName.value || '临时存放') : '根目录 (/)') : '',
    totalEpisodes: '' as any,
    currentEpisodes: 0,
    status: 'pending',
    enableCron: true,
    cronPreset: '2h',
    cronExpression: '0 */2 * * *',
    tmdbId: '',
    videoType: 'tv',
    enableTaskScraper: initEnableTmdb,
    posterPath: '',
    remark: '',
  });

  showForm.value = true;
  nextTick(() => {
    formContainerRef.value?.scrollIntoView({ behavior: 'smooth' });
  });
}

function openInlineEditForm(task: TaskItem) {
  isEditing.value = true;
  tmdbCandidates.value = [];
  resolvingShareCode.value = false;
  lastResolvedCode.value = '';

  let poster = task.posterPath || '';
  if (!poster && task.tmdbContent) {
    try {
      const parsed = JSON.parse(task.tmdbContent);
      poster = parsed.posterPath || parsed.poster_path || '';
    } catch {}
  }

  const exp = task.cronExpression || '0 */2 * * *';
  let detectedPreset = 'custom';
  if (exp === '*/30 * * * *') detectedPreset = '30m';
  else if (exp === '0 */2 * * *') detectedPreset = '2h';
  else if (exp === '0 */6 * * *') detectedPreset = '6h';
  else if (exp === '0 3 * * *') detectedPreset = '1d';
  else if (exp === '*/15 * * * *') detectedPreset = '15m';
  else if (exp === '0 * * * *') detectedPreset = '1h';

  showCustomCron.value = detectedPreset === 'custom';

  Object.assign(form, {
    id: task.id,
    accountId: task.accountId,
    shareLink: task.shareLink || task.shareUrl || '',
    accessCode: task.accessCode || task.shareCode || '',
    resourceName: task.resourceName || '',
    realFolderId: task.realFolderId || '/',
    realFolderName: task.realFolderName || '根目录 (/)',
    totalEpisodes: task.totalEpisodes && task.totalEpisodes > 0 ? task.totalEpisodes : '',
    currentEpisodes: task.currentEpisodes || 0,
    status: task.status || 'pending',
    enableCron: !!task.enableCron,
    cronPreset: detectedPreset,
    cronExpression: exp,
    tmdbId: task.tmdbId || '',
    videoType: (task.videoType as any) || 'tv',
    enableTaskScraper: task.enableTaskScraper === false ? false : Boolean(task.enableTaskScraper || task.tmdbId),
    posterPath: poster,
    remark: task.remark || '',
  });

  if (task.tmdbId) {
    let parsedContent: any = {};
    if (task.tmdbContent) {
      try {
        parsedContent = JSON.parse(task.tmdbContent);
      } catch {}
    }
    selectedCandidate.value = {
      id: Number(task.tmdbId) || 0,
      tmdbId: Number(task.tmdbId) || 0,
      title: task.resourceName,
      chineseTitle: task.resourceName,
      mediaType: task.videoType || 'tv',
      posterPath: poster,
      year: parsedContent.year || '',
      isAnime: parsedContent.isAnime,
      category: parsedContent.category,
      secondaryCategory: parsedContent.secondaryCategory,
      genreIds: parsedContent.genreIds || parsedContent.genre_ids,
    };
  } else {
    selectedCandidate.value = null;
  }

  showForm.value = true;
  nextTick(() => {
    formContainerRef.value?.scrollIntoView({ behavior: 'smooth' });
  });
}

function closeInlineForm() {
  showForm.value = false;
  showPansouSearch.value = false;
  isEditing.value = false;
  deletingTaskId.value = null;
  resettingTaskId.value = null;
}

// ================= 表单提交 =================
async function handleSubmit() {
  if (!form.accountId) {
    ElMessage.warning('请选择 139 网盘账号');
    return;
  }
  if (!form.shareLink.trim()) {
    ElMessage.warning('请输入 139 云盘分享链接');
    return;
  }
  if (!form.resourceName.trim()) {
    ElMessage.warning(form.enableTaskScraper ? '请输入剧集/任务名称，或通过 TMDB 检索选定' : '请输入任务/目录名称');
    return;
  }
  if (form.enableTaskScraper && !form.tmdbId) {
    ElMessage.warning('当前已开启“关联 TMDB 智能整理”，请点击“智能匹配”选定作品，或关闭开关切换为纯云盘同步');
    return;
  }

  const effectiveFolderId = form.realFolderId === '-11' ? '/' : (form.realFolderId || '/');
  const effectiveFolderName = form.realFolderName || '根目录 (/)';
  const useTmdb = Boolean(form.enableTaskScraper);

  if (!useTmdb && isStagingFolderSelection(effectiveFolderId, effectiveFolderName)) {
    ElMessage.warning(
      `纯云盘同步模式禁止保存到整理暂存区（${stagingFolderName.value || effectiveFolderName}），请重新选择非暂存区目录`
    );
    return;
  }

  submitting.value = true;
  try {
    const tmdbPayloadObj = useTmdb && (form.posterPath || form.tmdbId) ? {
      id: Number(form.tmdbId) || form.tmdbId,
      tmdbId: Number(form.tmdbId) || form.tmdbId,
      title: form.resourceName.trim(),
      year: selectedCandidate.value?.year || '',
      posterPath: form.posterPath || '',
      mediaType: form.videoType || 'tv',
      isAnime: selectedCandidate.value?.isAnime,
      category: selectedCandidate.value?.category,
      secondaryCategory: selectedCandidate.value?.secondaryCategory,
      genreIds: selectedCandidate.value?.genreIds,
    } : null;

    const payload: any = {
      accountId: Number(form.accountId),
      shareLink: form.shareLink.trim(),
      accessCode: form.accessCode.trim(),
      targetFolderId: effectiveFolderId,
      targetFolder: effectiveFolderName === '根目录 (/)' ? '/' : effectiveFolderName,
      realFolderId: effectiveFolderId,
      realFolderName: effectiveFolderName,
      resourceName: form.resourceName.trim(),
      totalEpisodes: Number(form.totalEpisodes) || 0,
      currentEpisodes: Number(form.currentEpisodes) || 0,
      status: form.status,
      enableCron: form.enableCron,
      cronExpression: form.enableCron ? form.cronExpression : '',
      tmdbId: useTmdb ? (form.tmdbId || '') : '',
      videoType: form.videoType,
      enableTaskScraper: useTmdb,
      posterPath: useTmdb ? (form.posterPath || '') : '',
      tmdbContent: tmdbPayloadObj ? JSON.stringify(tmdbPayloadObj) : '',
      remark: form.remark.trim(),
    };

    if (!isEditing.value) {
      await taskApi.createTask(payload);
      ElMessage.success('追更任务创建成功');
    } else {
      await taskApi.updateTask(form.id, payload);
      ElMessage.success('追更任务配置已更新');
    }

    closeInlineForm();
    await loadTasks();
  } catch (err: any) {
    ElMessage.error(`保存失败: ${err.message || '未知错误'}`);
  } finally {
    submitting.value = false;
  }
}

// ================= 原位触发执行 =================
async function handleExecuteTask(task: TaskItem) {
  executingMap.value[task.id] = true;
  try {
    await taskApi.executeTask(task.id);
    ElMessage.success(`任务《${task.resourceName}》已触发执行转存`);
    await loadTasks();
  } catch (err: any) {
    ElMessage.error(`执行失败: ${err.message || '未知错误'}`);
  } finally {
    executingMap.value[task.id] = false;
  }
}

// ================= 原位确认：重置进度 =================
function startResetProgress(task: TaskItem) {
  resettingTaskId.value = task.id;
  deletingTaskId.value = null;
}

function cancelResetProgress() {
  resettingTaskId.value = null;
}

async function confirmResetProgress(task: TaskItem) {
  try {
    await taskApi.updateTask(task.id, {
      currentEpisodes: 0,
      status: 'pending',
    });
    ElMessage.success(`《${task.resourceName}》追更进度已重置为 0`);
    resettingTaskId.value = null;
    await loadTasks();
  } catch (err: any) {
    ElMessage.error(`重置失败: ${err.message || '未知错误'}`);
  }
}

// ================= 原位确认：删除任务 =================
function startDeleteTask(taskId: number) {
  deletingTaskId.value = taskId;
  deleteCloudFiles.value = false;
  resettingTaskId.value = null;
}

function cancelDeleteTask() {
  deletingTaskId.value = null;
  deleteCloudFiles.value = false;
}

async function confirmDeleteTask(taskId: number) {
  try {
    await taskApi.deleteTask(taskId, deleteCloudFiles.value);
    ElMessage.success('追更任务已成功删除');
    deletingTaskId.value = null;
    await loadTasks();
  } catch (err: any) {
    ElMessage.error(`删除失败: ${err.message || '未知错误'}`);
  }
}

// ================= 辅助函数 =================
function getTaskYear(task: TaskItem): string {
  if (task.tmdbContent) {
    try {
      const p = JSON.parse(task.tmdbContent);
      if (p.year) return String(p.year);
    } catch {}
  }
  const match = (task.resourceName || '').match(/\b(19\d\d|20\d\d)\b/);
  return match ? match[1] : '';
}

function isTaskInStaging(task: TaskItem): boolean {
  if (!stagingFolderId.value && !stagingFolderName.value) return false;
  return Boolean(
    (stagingFolderId.value && task.realFolderId === stagingFolderId.value) ||
    (stagingFolderName.value && task.realFolderName === stagingFolderName.value)
  );
}

async function copyTaskLink(task: TaskItem) {
  const link = task.shareLink || task.shareUrl;
  if (!link) return;
  const fullText = task.accessCode ? `${link} 提取码: ${task.accessCode}` : link;
  try {
    await navigator.clipboard.writeText(fullText);
    ElMessage.success('已复制分享链接');
  } catch {
    ElMessage.info(fullText);
  }
}

function formatPosterUrl(path?: string) {
  if (!path) return '';
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  return `https://image.tmdb.org/t/p/w200${path.startsWith('/') ? '' : '/'}${path}`;
}

function formatDateTime(str?: string) {
  if (!str) return '-';
  try {
    const d = new Date(str);
    if (isNaN(d.getTime())) return str;
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch {
    return str;
  }
}

function formatCandidateCategory(item?: TmdbCandidateItem | null): string {
  if (!item) return '电视剧';
  if (item.secondaryCategory) return item.secondaryCategory;
  const gIds = item.genreIds || [];
  if (Array.isArray(gIds) && (gIds.includes(16) || gIds.includes('16' as any))) {
    return item.mediaType === 'movie' ? '动画电影' : '国漫';
  }
  if (item.isAnime) return item.mediaType === 'movie' ? '动画电影' : '动漫';
  return item.mediaType === 'movie' ? '电影' : '电视剧';
}

function getTaskCategoryBadge(task: TaskItem): string {
  if (task.tmdbContent) {
    try {
      const parsed = JSON.parse(task.tmdbContent);
      if (parsed.secondaryCategory) return parsed.secondaryCategory;
      const gIds = parsed.genreIds || parsed.genre_ids || [];
      if (Array.isArray(gIds) && (gIds.includes(16) || gIds.includes('16'))) {
        return task.videoType === 'movie' ? '动画电影' : '国漫';
      }
      if (parsed.isAnime) return task.videoType === 'movie' ? '动画电影' : '动漫';
    } catch {}
  }
  return task.videoType === 'movie' ? '电影' : '剧集';
}

function getErrorTier(errText?: string) {
  if (!errText) return null;
  const match = errText.match(/^\[([^\]]+)\]/);
  const typeName = match ? match[1] : '';
  const fatalTypes = ['链接失效', '链接过期', '访问次数超限', '权限不足', '用户信息查询失败'];
  if (fatalTypes.includes(typeName)) {
    return { type: 'fatal', label: `致命: ${typeName}` };
  }
  return { type: 'retry', label: typeName ? `异常: ${typeName}` : '运行异常' };
}
</script>

<template>
  <div class="tasks-container space-y-6 w-full pb-16 text-slate-800 dark:text-slate-100">
    <!-- ================= 顶部统计概览 ================= -->
    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
      <div class="settings-card !p-5 flex items-center justify-between">
        <div>
          <p class="text-xs font-semibold text-slate-400 uppercase tracking-wider mb-1">追更任务总量</p>
          <h3 class="text-2xl font-bold text-slate-900 dark:text-white">{{ stats.total }}</h3>
        </div>
        <div class="w-12 h-12 rounded-xl bg-blue-500/10 text-blue-500 flex items-center justify-center shrink-0">
          <Layers class="w-6 h-6" />
        </div>
      </div>

      <div class="settings-card !p-5 flex items-center justify-between">
        <div>
          <p class="text-xs font-semibold text-emerald-500 uppercase tracking-wider mb-1">活跃追更中</p>
          <h3 class="text-2xl font-bold text-emerald-600 dark:text-emerald-400">{{ stats.running }}</h3>
        </div>
        <div class="w-12 h-12 rounded-xl bg-emerald-500/10 text-emerald-500 flex items-center justify-center shrink-0">
          <Play class="w-6 h-6 fill-current" />
        </div>
      </div>

      <div class="settings-card !p-5 flex items-center justify-between">
        <div>
          <p class="text-xs font-semibold text-indigo-500 uppercase tracking-wider mb-1">已完结归档</p>
          <h3 class="text-2xl font-bold text-indigo-600 dark:text-indigo-400">{{ stats.completed }}</h3>
        </div>
        <div class="w-12 h-12 rounded-xl bg-indigo-500/10 text-indigo-500 flex items-center justify-center shrink-0">
          <CheckCircle2 class="w-6 h-6" />
        </div>
      </div>

      <div class="settings-card !p-5 flex items-center justify-between">
        <div>
          <p class="text-xs font-semibold text-rose-500 uppercase tracking-wider mb-1">异常待排查</p>
          <h3 class="text-2xl font-bold text-rose-600 dark:text-rose-400">{{ stats.failed }}</h3>
        </div>
        <div class="w-12 h-12 rounded-xl bg-rose-500/10 text-rose-500 flex items-center justify-center shrink-0">
          <AlertTriangle class="w-6 h-6" />
        </div>
      </div>
    </div>

    <!-- ================= 过滤与操作工具栏 ================= -->
    <div class="settings-card !p-4 flex flex-wrap items-center justify-between gap-4">
      <div class="flex flex-wrap items-center gap-3">
        <!-- 状态胶囊选项卡 -->
        <div class="flex items-center p-1 bg-slate-100 dark:bg-slate-900/60 rounded-xl border border-slate-200/60 dark:border-slate-700/60 text-xs font-medium">
          <button
            type="button"
            class="px-3 py-1.5 rounded-lg transition-all cursor-pointer"
            :class="filterStatus === 'all' ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-white shadow-xs font-semibold' : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'"
            @click="filterStatus = 'all'"
          >
            全部 ({{ stats.total }})
          </button>
          <button
            type="button"
            class="px-3 py-1.5 rounded-lg transition-all cursor-pointer"
            :class="filterStatus === 'pending' ? 'bg-white dark:bg-slate-700 text-emerald-600 dark:text-white shadow-xs font-semibold' : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'"
            @click="filterStatus = 'pending'"
          >
            追更中 ({{ stats.running }})
          </button>
          <button
            type="button"
            class="px-3 py-1.5 rounded-lg transition-all cursor-pointer"
            :class="filterStatus === 'completed' ? 'bg-white dark:bg-slate-700 text-indigo-600 dark:text-white shadow-xs font-semibold' : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'"
            @click="filterStatus = 'completed'"
          >
            已完结 ({{ stats.completed }})
          </button>
          <button
            type="button"
            class="px-3 py-1.5 rounded-lg transition-all cursor-pointer"
            :class="filterStatus === 'failed' ? 'bg-white dark:bg-slate-700 text-rose-600 dark:text-white shadow-xs font-semibold' : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'"
            @click="filterStatus = 'failed'"
          >
            异常 ({{ stats.failed }})
          </button>
        </div>

        <!-- 搜索输入框 -->
        <div class="relative w-64">
          <Search class="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          <input
            v-model="searchQuery"
            type="text"
            placeholder="搜索剧名 / 备注 / TMDB..."
            class="input-base !h-8.5 !pl-9 !text-xs w-full"
          />
        </div>
      </div>

      <div class="flex items-center gap-2.5">
        <button
          type="button"
          class="btn-default text-xs h-8.5 px-3 flex items-center gap-1.5 cursor-pointer"
          :disabled="loading"
          @click="loadTasks"
        >
          <RefreshCw class="w-3.5 h-3.5" :class="{ 'animate-spin': loading }" />
          <span>刷新</span>
        </button>

        <!-- 新建任务按钮（切换展开内联表单） -->
        <button
          type="button"
          class="btn-primary text-xs h-8.5 px-4 font-semibold flex items-center gap-1.5 shadow-xs cursor-pointer"
          @click="showForm ? closeInlineForm() : openInlineAddForm()"
        >
          <Plus v-if="!showForm" class="w-4 h-4" />
          <X v-else class="w-4 h-4" />
          <span>{{ showForm ? '收起表单' : '新建追更任务' }}</span>
        </button>
      </div>
    </div>

    <!-- ================= 内联表单卡片 (零弹窗：页面内直接平滑展开) ================= -->
    <div
      v-if="showForm"
      ref="formContainerRef"
      class="settings-card !p-5 border-2 border-blue-500/20 dark:border-blue-400/20 shadow-md relative animate-fadeIn"
    >
      <!-- 表单头部 -->
      <div class="flex items-center justify-between pb-3.5 mb-4 border-b border-gray-100 dark:border-gray-800">
        <div class="flex items-center gap-3">
          <div class="w-9 h-9 rounded-xl bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
            <Film class="w-5 h-5" />
          </div>
          <div>
            <h3 class="text-sm font-bold text-gray-900 dark:text-white leading-snug">
              {{ isEditing ? `编辑追更任务：《${form.resourceName || '未命名'}》` : '新建追更任务' }}
            </h3>
            <p class="text-xs text-gray-500 dark:text-gray-400">
              {{ isEditing ? '修改追更配置、轮询周期与 TMDB 权威绑定信息' : '添加 139 移动云盘分享链接并自动执行更新检测与入库' }}
            </p>
          </div>
        </div>

        <div class="flex items-center gap-3">
          <!-- 录入模式切换胶囊（仅在新建模式下展示） -->
          <div
            v-if="!isEditing"
            class="flex items-center p-0.5 bg-slate-100 dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-medium"
          >
            <button
              type="button"
              class="px-2.5 py-1 rounded-md transition-all flex items-center gap-1.5 cursor-pointer"
              :class="activeAddMode === 'link'
                ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-blue-400 shadow-xs font-semibold'
                : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'"
              @click="activeAddMode = 'link'"
            >
              <Link class="w-3.5 h-3.5" />
              <span>已有链接</span>
            </button>
            <button
              type="button"
              class="px-2.5 py-1 rounded-md transition-all flex items-center gap-1.5 cursor-pointer"
              :class="activeAddMode === 'search'
                ? 'bg-white dark:bg-slate-700 text-blue-600 dark:text-blue-400 shadow-xs font-semibold'
                : 'text-slate-500 hover:text-slate-800 dark:hover:text-slate-200'"
              @click="switchToSearchMode"
            >
              <Search class="w-3.5 h-3.5" />
              <span>盘搜找资源</span>
            </button>
          </div>

          <button
            type="button"
            class="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors cursor-pointer"
            title="关闭表单"
            @click="closeInlineForm"
          >
            <X class="w-4 h-4" />
          </button>
        </div>
      </div>

      <!-- 模式 2: 盘搜找资源卡片（全网检索并一键带入表单） -->
      <div v-if="!isEditing && activeAddMode === 'search'" class="space-y-4">
        <!-- 引导小贴士 -->
        <div class="p-3.5 rounded-xl bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200/80 dark:border-blue-900/50 flex items-start gap-2.5 text-xs text-blue-700 dark:text-blue-300">
          <Sparkles class="w-4 h-4 shrink-0 text-blue-500 mt-0.5" />
          <div class="leading-relaxed">
            <p class="font-medium">盘搜找资源：输入想追的影视剧名，全网检索 139 移动云盘可用资源。</p>
            <p class="text-[11px] text-blue-600/80 dark:text-blue-400/80 mt-0.5">
              选定资源后，系统会自动为您填入分享链接、提取码并自动智能匹配 TMDB，您只需确认后即可一键创建追更！
            </p>
          </div>
        </div>

        <!-- 搜索输入框与按钮组 -->
        <div class="flex items-center gap-2">
          <div class="flex-1 flex items-center bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg px-3 h-10 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/15 transition-all">
            <Search class="w-4 h-4 text-slate-400 shrink-0 mr-2.5" />
            <input
              v-model="pansouKeyword"
              type="text"
              placeholder="输入影视剧名搜索 139 网盘资源（如: 仙逆 / 凡人修仙传 / 繁花）"
              class="w-full bg-transparent text-xs text-slate-900 dark:text-slate-100 outline-none placeholder:text-slate-400"
              @keydown.enter.prevent="handlePansouSearch(false)"
            />
            <button
              v-if="pansouKeyword"
              type="button"
              class="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 shrink-0 cursor-pointer p-0.5 ml-1"
              title="清空关键词"
              @click="pansouKeyword = ''"
            >
              <X class="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            class="btn-primary text-xs h-10 px-5 flex items-center gap-1.5 shrink-0 disabled:opacity-50 cursor-pointer font-medium"
            :disabled="pansouSearching || !pansouKeyword.trim()"
            @click="handlePansouSearch(false)"
          >
            <RefreshCw v-if="pansouSearching" class="w-3.5 h-3.5 animate-spin" />
            <Search v-else class="w-3.5 h-3.5" />
            <span>{{ pansouSearching ? '检索中...' : '搜索 139 资源' }}</span>
          </button>
        </div>

        <!-- 服务异常温情友好引导卡片（告别 ECONNREFUSED 乱码） -->
        <div
          v-if="pansouError"
          class="p-4 rounded-xl border border-amber-200 dark:border-amber-900/50 bg-amber-50/70 dark:bg-amber-950/20 text-xs space-y-2.5"
        >
          <div class="flex items-start gap-2.5">
            <AlertTriangle class="w-4 h-4 shrink-0 text-amber-500 mt-0.5" />
            <div class="space-y-1">
              <p class="font-semibold text-amber-800 dark:text-amber-300">
                盘搜服务暂时无法连接
              </p>
              <p class="text-amber-700/90 dark:text-amber-400/90 leading-relaxed text-[11px]">
                {{ pansouError }}
              </p>
            </div>
          </div>
          <div class="flex items-center gap-2 pt-1 pl-6.5">
            <button
              type="button"
              class="btn-default !text-xs !h-7 !px-3 font-medium flex items-center gap-1 text-slate-700 dark:text-slate-200"
              @click="activeAddMode = 'link'"
            >
              <Link class="w-3 h-3 text-blue-500" />
              <span>切换为手动填入链接</span>
            </button>
            <router-link
              to="/settings"
              class="inline-flex items-center gap-1 text-[11px] text-amber-700 hover:text-amber-900 dark:text-amber-400 dark:hover:text-amber-200 font-medium underline px-2 py-1"
            >
              <Sliders class="w-3 h-3" />
              <span>检查盘搜服务配置</span>
            </router-link>
          </div>
        </div>

        <!-- 候选资源卡片列表 -->
        <div v-if="pansouCandidates.length > 0" class="space-y-2.5">
          <div class="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 px-0.5">
            <span>找到 {{ pansouCandidates.length }} 条 139 移动云盘资源（点击直接采用并创建）：</span>
            <span v-if="lastSearchedKeyword" class="text-[11px] font-mono">「{{ lastSearchedKeyword }}」</span>
          </div>

          <div class="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-72 overflow-y-auto pr-1">
            <div
              v-for="(item, idx) in pansouCandidates"
              :key="item.link + idx"
              class="p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-blue-500 dark:hover:border-blue-500 hover:shadow-xs transition-all cursor-pointer flex items-start justify-between gap-3 group"
              @click="applyPansouCandidate(item)"
            >
              <div class="min-w-0 flex-1">
                <div class="text-xs font-semibold text-slate-900 dark:text-white truncate group-hover:text-blue-600 dark:group-hover:text-blue-400" :title="item.title">
                  {{ item.title }}
                </div>
                <div class="flex items-center gap-2 mt-1.5 text-[11px] text-slate-400">
                  <span v-if="item.sizeFormatted" class="font-mono text-slate-700 dark:text-slate-300 font-medium">
                    {{ item.sizeFormatted }}
                  </span>
                  <span v-if="item.source" class="truncate max-w-[140px]">
                    {{ item.source }}
                  </span>
                  <span v-if="item.password" class="px-1.5 py-0.2 rounded bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800 font-mono text-[10px]">
                    提取码: {{ item.password }}
                  </span>
                </div>
              </div>
              <button
                type="button"
                class="px-2.5 py-1 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-300 group-hover:border-blue-500 group-hover:bg-blue-50 group-hover:text-blue-600 dark:group-hover:bg-blue-950 dark:group-hover:text-blue-400 shrink-0 transition-colors"
                @click.stop="applyPansouCandidate(item)"
              >
                选用此资源
              </button>
            </div>
          </div>
        </div>

        <!-- 空状态提示 -->
        <div
          v-else-if="hasSearched && !pansouSearching && !pansouError"
          class="py-8 text-center text-xs text-slate-400 space-y-2 border border-dashed border-slate-200 dark:border-slate-800 rounded-xl"
        >
          <Inbox class="w-8 h-8 mx-auto text-slate-300 dark:text-slate-600" />
          <p class="font-medium text-slate-500">未在全网检索到与「{{ lastSearchedKeyword }}」匹配的 139 移动云盘资源</p>
          <p class="text-[11px] text-slate-400">
            提示：可尝试更精简的剧名关键词，或直接
            <button type="button" class="text-blue-500 underline font-medium hover:text-blue-600 cursor-pointer" @click="activeAddMode = 'link'">
              切换回手动粘贴分享链接
            </button>
          </p>
        </div>
      </div>

      <!-- 模式 1: 完整的追更配置表单（紧凑网格布局，所有同行标签与输入框严格齐平） -->
      <form v-show="activeAddMode === 'link' || isEditing" @submit.prevent="handleSubmit" class="space-y-4">
        <!-- 第 1 行: 链接/口令（适度宽度）+ 提取码 + 总集数 + 备注 -->
        <div class="grid grid-cols-1 md:grid-cols-12 gap-4">
          <div class="md:col-span-5">
            <div class="h-6 flex items-center justify-between mb-1.5">
              <label class="text-xs font-semibold text-gray-700 dark:text-gray-300">
                139 分享链接 / 口令 <span class="text-red-500">*</span>
              </label>
              <div class="flex items-center gap-1.5">
                <button
                  v-if="extractShareCode(form.shareLink)"
                  type="button"
                  class="cursor-pointer inline-flex items-center gap-1 text-[11px] font-medium h-6 px-2 rounded-md border border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-300 hover:border-blue-300 transition-all disabled:opacity-50"
                  :disabled="resolvingShareCode"
                  title="通过 139 官方接口将 /*口令:/ 解析为分享外链"
                  @click="resolveShareCodeInput(form.shareLink, true)"
                >
                  <RefreshCw class="w-3 h-3" :class="{ 'animate-spin': resolvingShareCode }" />
                  <span>{{ resolvingShareCode ? '解析中...' : '解析口令' }}</span>
                </button>
                <button
                  type="button"
                  class="cursor-pointer inline-flex items-center gap-1 text-[11px] font-medium h-6 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:border-slate-300 dark:hover:border-slate-600 transition-all"
                  title="从剪贴板读取并解析链接、口令与提取码"
                  @click="handlePasteShareLink"
                >
                  <Copy class="w-3 h-3 text-slate-400" />
                  <span>粘贴</span>
                </button>
              </div>
            </div>
            <input
              v-model="form.shareLink"
              type="text"
              placeholder="粘贴 139 分享链接或 /*口令:/"
              class="input-base !h-9 text-xs font-mono w-full"
              required
              @input="handleShareLinkInput(form.shareLink)"
              @blur="handleShareLinkBlur"
            />
          </div>

          <div class="md:col-span-2">
            <div class="h-6 flex items-center mb-1.5">
              <label class="text-xs font-semibold text-gray-700 dark:text-gray-300">
                提取码 (选填)
              </label>
            </div>
            <input
              v-model="form.accessCode"
              type="text"
              placeholder="无则留空"
              class="input-base !h-9 text-xs font-mono w-full"
            />
          </div>

          <div class="md:col-span-2">
            <div class="h-6 flex items-center mb-1.5">
              <label class="text-xs font-semibold text-gray-700 dark:text-gray-300">
                总集数 (选填)
              </label>
            </div>
            <input
              v-model="form.totalEpisodes"
              type="number"
              min="1"
              placeholder="连载留空"
              class="input-base !h-9 text-xs font-mono w-full"
            />
          </div>

          <div class="md:col-span-3">
            <div class="h-6 flex items-center mb-1.5">
              <label class="text-xs font-semibold text-gray-700 dark:text-gray-300">
                任务备注 (选填)
              </label>
            </div>
            <input
              v-model="form.remark"
              type="text"
              placeholder="例如: 某论坛更新"
              class="input-base !h-9 text-xs w-full"
            />
          </div>
        </div>

        <!-- 第 2 行: 整理与同步模式 + 影视名称与 TMDB 匹配 -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <div class="h-6 flex items-center justify-between mb-1.5">
              <label class="text-xs font-semibold text-gray-700 dark:text-gray-300">
                整理与同步模式
              </label>
              <span class="text-[11px]" :class="form.enableTaskScraper ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'">
                {{ form.enableTaskScraper ? 'TMDB 智能整理' : '纯云盘增量同步' }}
              </span>
            </div>
            <div class="h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/50 flex items-center justify-between gap-2">
              <div class="flex items-center gap-2 min-w-0">
                <ShieldCheck class="w-4 h-4 shrink-0" :class="form.enableTaskScraper ? 'text-emerald-500' : 'text-slate-400'" />
                <span class="text-xs text-slate-700 dark:text-slate-200 truncate">
                  关联 TMDB 智能整理（可选）
                </span>
              </div>
              <button
                type="button"
                role="switch"
                :aria-checked="form.enableTaskScraper"
                class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none"
                :class="form.enableTaskScraper ? 'bg-emerald-600' : 'bg-slate-300 dark:bg-slate-600'"
                @click="toggleTaskTmdb(!form.enableTaskScraper)"
              >
                <span
                  class="pointer-events-none inline-block h-4 w-4 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out"
                  :class="form.enableTaskScraper ? 'translate-x-4' : 'translate-x-0'"
                />
              </button>
            </div>
          </div>

          <div>
            <div class="h-6 flex items-center justify-between mb-1.5">
              <label class="text-xs font-semibold text-gray-700 dark:text-gray-300">
                {{ form.enableTaskScraper ? '影视名称与 TMDB 匹配' : '任务 / 保存目录名称' }} <span class="text-red-500">*</span>
              </label>
            </div>
            <div class="flex items-center gap-2">
              <input
                v-model="form.resourceName"
                type="text"
                :placeholder="form.enableTaskScraper ? '例如: 凡人修仙传 / 仙逆' : '例如: 学习资料 / 凡人修仙传'"
                class="input-base !h-9 text-xs flex-1"
                required
                @input="handleResourceNameInput"
              />
              <button
                v-if="form.enableTaskScraper"
                type="button"
                class="btn-default text-xs h-9 px-3 shrink-0 flex items-center gap-1 cursor-pointer font-medium"
                :disabled="tmdbSearching"
                @click="searchTmdbCandidates"
                title="向 TMDB 权威媒体库检索该剧元数据与海报"
              >
                <RefreshCw v-if="tmdbSearching" class="w-3.5 h-3.5 animate-spin" />
                <Search v-else class="w-3.5 h-3.5 text-blue-500" />
                <span>{{ tmdbSearching ? '检索中...' : '智能匹配' }}</span>
              </button>
            </div>
          </div>
        </div>

        <!-- TMDB 已绑定条目卡片 -->
        <div
          v-if="form.enableTaskScraper && form.tmdbId"
          class="p-4 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/80 dark:border-emerald-800/60 flex items-center justify-between"
        >
          <div class="flex items-center gap-3.5">
            <div class="w-12 h-16 rounded-lg bg-emerald-100 dark:bg-emerald-900/60 overflow-hidden shrink-0 border border-emerald-300 dark:border-emerald-700 flex items-center justify-center shadow-xs">
              <img
                v-if="form.posterPath"
                :src="formatPosterUrl(form.posterPath)"
                :alt="form.resourceName"
                class="w-full h-full object-cover"
              />
              <ShieldCheck v-else class="w-6 h-6 text-emerald-500" />
            </div>
            <div>
              <div class="flex items-center gap-2 mb-1">
                <h4 class="font-bold text-slate-900 dark:text-white text-sm">
                  《{{ selectedCandidate?.chineseTitle || selectedCandidate?.title || form.resourceName }}》
                  <span v-if="selectedCandidate?.year" class="text-xs font-normal text-slate-500 ml-1">
                    ({{ selectedCandidate.year }})
                  </span>
                </h4>
                <span class="px-2 py-0.5 text-[11px] font-semibold bg-emerald-500 text-white rounded-md">
                  TMDB: {{ form.tmdbId }}
                </span>
                <span class="px-2 py-0.5 text-[11px] font-semibold rounded-md bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300">
                  {{ formatCandidateCategory(selectedCandidate) }}
                </span>
              </div>
              <p class="text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-1">
                <CheckCircle2 class="w-3.5 h-3.5" />
                已锁定 TMDB 官方权威条目，整理引擎将依据该作品元数据进行规范化归档！
              </p>
            </div>
          </div>
          <button
            type="button"
            class="text-xs text-rose-500 hover:text-rose-700 font-medium px-2 py-1 rounded hover:bg-rose-50 dark:hover:bg-rose-950/30 cursor-pointer"
            @click="clearCandidate"
          >
            解除绑定
          </button>
        </div>

        <!-- TMDB 候选卡片列表 -->
        <div v-if="form.enableTaskScraper && tmdbCandidates.length > 0 && !form.tmdbId" class="space-y-2">
          <p class="text-xs font-semibold text-slate-500">
            检索到 {{ tmdbCandidates.length }} 条候选作品，请点击选定匹配条目：
          </p>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-56 overflow-y-auto pr-1">
            <div
              v-for="item in tmdbCandidates"
              :key="item.tmdbId || item.id"
              class="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:border-emerald-500 dark:hover:border-emerald-500 hover:bg-emerald-50/30 dark:hover:bg-emerald-950/20 cursor-pointer transition-all flex items-start gap-2.5 group"
              @click="selectCandidate(item)"
            >
              <div class="w-10 h-14 rounded bg-slate-100 dark:bg-slate-800 shrink-0 overflow-hidden flex items-center justify-center">
                <img
                  v-if="item.posterPath"
                  :src="formatPosterUrl(item.posterPath)"
                  class="w-full h-full object-cover"
                />
                <Film v-else class="w-4 h-4 text-slate-400" />
              </div>
              <div class="flex-1 min-w-0">
                <div class="font-bold text-xs text-slate-900 dark:text-white truncate group-hover:text-emerald-600">
                  {{ item.chineseTitle || item.name || item.title }}
                </div>
                <div class="text-[11px] text-slate-400 truncate flex items-center gap-1">
                  <span v-if="item.year">{{ item.year }} 年 · </span>
                  <span class="text-slate-500 dark:text-slate-400 font-medium">
                    {{ formatCandidateCategory(item) }}
                  </span>
                  <span> · ID: {{ item.tmdbId || item.id }}</span>
                </div>
                <p v-if="item.overview" class="text-[10px] text-slate-400 line-clamp-1 mt-0.5">
                  {{ item.overview }}
                </p>
              </div>
            </div>
          </div>
        </div>

        <!-- 第 3 行: 139 移动云盘账号 * + 云盘保存目标目录 *（双必填同行，消除重复跳转） -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <div class="h-6 flex items-center justify-between mb-1.5">
              <label class="text-xs font-semibold text-gray-700 dark:text-gray-300">
                139 移动云盘账号 <span class="text-red-500">*</span>
              </label>
            </div>
            <select
              v-if="accounts.length > 0"
              v-model="form.accountId"
              class="input-base !h-9 text-xs w-full bg-white dark:bg-slate-900"
              required
            >
              <option v-for="acc in accounts" :key="acc.id" :value="acc.id">
                {{ acc.alias || acc.username }} (ID: {{ acc.id }}){{ acc.isActive === false ? ' - 凭证失效' : '' }}
              </option>
            </select>
            <div
              v-else
              class="h-9 px-3 rounded-lg border border-amber-200 dark:border-amber-800/70 bg-amber-50/70 dark:bg-amber-950/20 flex items-center justify-between gap-2 text-xs text-amber-700 dark:text-amber-300"
            >
              <span class="truncate">尚未登录 139 云盘账号</span>
              <router-link
                to="/accounts"
                class="shrink-0 font-semibold text-amber-800 dark:text-amber-200 underline hover:opacity-80"
              >
                去扫码登录
              </router-link>
            </div>
          </div>

          <div>
            <div class="h-6 flex items-center justify-between mb-1.5">
              <label class="text-xs font-semibold text-gray-700 dark:text-gray-300">
                云盘保存目标目录 <span class="text-red-500">*</span>
              </label>
              <span v-if="form.enableTaskScraper && hasAvailableAccount" class="text-[11px] text-emerald-600 dark:text-emerald-400">
                由整理中心统一接管
              </span>
              <span v-else-if="!form.enableTaskScraper && hasAvailableAccount" class="text-[11px] text-amber-600 dark:text-amber-400">
                请勿选择整理暂存区
              </span>
            </div>

            <!-- 未登录或账号失效：仅简洁提示依赖账号登录，不重复放跳转按钮，也不误显示根目录 -->
            <div
              v-if="!hasAvailableAccount"
              class="h-9 px-3 rounded-lg border border-dashed border-slate-300 dark:border-slate-700 bg-slate-50/60 dark:bg-slate-800/40 flex items-center gap-2 text-xs text-slate-400"
            >
              <Folder class="w-4 h-4 shrink-0 text-slate-300 dark:text-slate-600" />
              <span class="truncate">请先在左侧登录 139 云盘账号后选择保存目录</span>
            </div>

            <!-- TMDB 整理模式：展示自动汇入暂存区 -->
            <div
              v-else-if="form.enableTaskScraper"
              class="h-9 px-3 rounded-lg border border-emerald-200/80 dark:border-emerald-800/60 bg-emerald-50/50 dark:bg-emerald-950/20 flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-300"
            >
              <Folder class="w-4 h-4 shrink-0 text-emerald-500" />
              <span class="truncate">自动汇入暂存区（{{ stagingFolderName || '临时存放' }}）并规范归档</span>
            </div>

            <!-- 纯云盘同步模式且已登录账号：显示已选目录与选择按钮（若指向暂存区则标红告警） -->
            <div
              v-else
              class="h-9 pl-3 pr-1.5 rounded-lg border flex items-center justify-between gap-2"
              :class="isPureSyncTargetingStaging
                ? 'border-amber-400 dark:border-amber-700 bg-amber-50/70 dark:bg-amber-950/30'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'"
            >
              <div class="flex items-center gap-2 min-w-0">
                <AlertTriangle v-if="isPureSyncTargetingStaging" class="w-4 h-4 shrink-0 text-amber-500" />
                <Folder v-else class="w-4 h-4 shrink-0 text-sky-500" />
                <span
                  class="text-xs font-mono truncate"
                  :class="isPureSyncTargetingStaging ? 'text-amber-700 dark:text-amber-300 font-medium' : 'text-slate-700 dark:text-slate-200'"
                  :title="isPureSyncTargetingStaging ? '纯云盘同步禁止落入整理暂存区，请重新选择目录' : (form.realFolderName || '根目录 (/)')"
                >
                  {{ isPureSyncTargetingStaging ? `禁止落入暂存区 (${form.realFolderName})，请改选目录` : (form.realFolderName || '根目录 (/)') }}
                </span>
              </div>
              <button
                type="button"
                class="btn-default text-[11px] !h-6.5 px-2.5 shrink-0 flex items-center gap-1 cursor-pointer"
                @click="showFolderSelector = true"
              >
                <span>选择目录</span>
              </button>
            </div>
          </div>
        </div>

        <!-- 第 4 行: 追更轮询周期 + 提交操作栏（左右齐平收尾） -->
        <div class="pt-1 flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div class="flex-1 min-w-0">
            <div class="h-6 flex items-center justify-between mb-1.5">
              <label class="text-xs font-semibold text-gray-700 dark:text-gray-300">
                追更轮询周期
              </label>
              <button
                type="button"
                class="text-[11px] text-blue-600 dark:text-blue-400 hover:underline cursor-pointer select-none"
                @click="showCustomCron = !showCustomCron"
              >
                {{ showCustomCron ? '收起自定义' : '自定义 Cron' }}
              </button>
            </div>
            <div class="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
              <button
                v-for="p in [
                  { id: '30m', label: '30分钟 (急速)' },
                  { id: '2h', label: '2小时 (推荐)' },
                  { id: '6h', label: '6小时 (平缓)' },
                  { id: '1d', label: '每天一次' },
                ]"
                :key="p.id"
                type="button"
                class="h-9 px-2 text-[11px] rounded-lg border transition-all cursor-pointer text-center flex items-center justify-center"
                :class="form.cronPreset === p.id ? 'bg-blue-50 dark:bg-blue-950/60 border-blue-500 text-blue-600 dark:text-blue-400 font-bold' : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:border-slate-300 dark:hover:border-slate-600'"
                @click="handleCronPresetChange(p.id)"
              >
                {{ p.label }}
              </button>
            </div>
            <input
              v-show="showCustomCron"
              v-model="form.cronExpression"
              type="text"
              placeholder="Cron 表达式，如: 0 */2 * * *"
              class="input-base !h-9 text-xs font-mono w-full mt-2"
            />
          </div>

          <div class="flex items-center justify-end gap-2.5 shrink-0">
            <button
              type="button"
              class="btn-default text-xs h-9 px-4 cursor-pointer"
              @click="closeInlineForm"
            >
              取消
            </button>
            <button
              type="submit"
              class="btn-primary text-xs h-9 px-5 font-semibold flex items-center gap-1.5 shadow-sm cursor-pointer"
              :disabled="submitting"
            >
              <RefreshCw v-if="submitting" class="w-3.5 h-3.5 animate-spin" />
              <span>{{ submitting ? '保存中...' : (isEditing ? '保存修改并更新追更配置' : '立即创建追更任务') }}</span>
            </button>
          </div>
        </div>
      </form>
    </div>

    <!-- ================= 任务列表为空状态 ================= -->
    <div
      v-if="!loading && filteredTasks.length === 0"
      class="settings-card !py-16 text-center text-slate-400 dark:text-slate-500"
    >
      <Inbox class="w-12 h-12 mx-auto mb-3 text-slate-300 dark:text-slate-600" />
      <h4 class="text-sm font-bold text-slate-700 dark:text-slate-300 mb-1">
        暂无符合条件的追更任务
      </h4>
      <p class="text-xs text-slate-400 max-w-sm mx-auto mb-4">
        可点击上方「新建追更任务」，粘贴 139 移动云盘外链，系统将定时自动转存至指定暂存区并协同整理归档
      </p>
      <button
        type="button"
        class="btn-primary text-xs h-8.5 px-4 font-semibold inline-flex items-center gap-1.5 cursor-pointer"
        @click="openInlineAddForm"
      >
        <Plus class="w-4 h-4" />
        <span>添加首个追更任务</span>
      </button>
    </div>

    <!-- ================= 任务卡片网格列表 (与账号页面 100% 对齐的卡片式架构) ================= -->
    <div v-else class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4.5">
      <div
        v-for="task in filteredTasks"
        :key="task.id"
        class="settings-card !p-4 flex flex-col justify-between transition-all hover:shadow-md relative overflow-hidden group border border-slate-200/80 dark:border-slate-800"
        :class="{
          'border-rose-300 dark:border-rose-900/60': task.status === 'failed' || (task.lastError && task.lastError.trim().length > 0),
          'border-emerald-300 dark:border-emerald-800/60': task.status === 'completed',
        }"
      >
        <div>
          <!-- 卡片上部：海报 + 作品权威档案 + 状态 -->
          <div class="flex items-start gap-3.5 mb-3.5">
            <!-- 影视海报封面（增强质感与清晰度） -->
            <div class="w-16 h-23 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200/80 dark:border-slate-700/80 shrink-0 overflow-hidden flex items-center justify-center shadow-xs relative group/poster">
              <img
                v-if="task.posterPath"
                :src="formatPosterUrl(task.posterPath)"
                :alt="task.resourceName"
                class="w-full h-full object-cover"
                loading="lazy"
              />
              <Tv v-else-if="task.videoType === 'tv'" class="w-7 h-7 text-slate-400" />
              <Film v-else class="w-7 h-7 text-slate-400" />

              <!-- 角标：影视分类与年份 -->
              <span
                class="absolute bottom-1 right-1 px-1.5 py-0.5 text-[9px] font-bold backdrop-blur rounded bg-black/70 text-white"
              >
                {{ getTaskCategoryBadge(task) }}
              </span>
            </div>

            <!-- 作品核心属性 -->
            <div class="min-w-0 flex-1 flex flex-col justify-between h-23 py-0.5">
              <div>
                <div class="flex items-center justify-between gap-1.5 mb-1.5">
                  <h3 class="text-base font-bold text-slate-900 dark:text-white truncate" :title="task.resourceName">
                    《{{ task.resourceName }}》
                  </h3>

                  <!-- 运行状态指示点与文案 -->
                  <span
                    class="px-2 py-0.5 rounded-full text-[10px] font-semibold flex items-center gap-1 shrink-0"
                    :class="{
                      'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/60 dark:text-emerald-400 border border-emerald-200/80 dark:border-emerald-800': task.status === 'pending' || task.status === 'processing' || (task.status as string) === 'running',
                      'bg-indigo-50 text-indigo-600 dark:bg-indigo-950/60 dark:text-indigo-400 border border-indigo-200/80 dark:border-indigo-800': task.status === 'completed',
                      'bg-rose-50 text-rose-600 dark:bg-rose-950/60 dark:text-rose-400 border border-rose-200/80 dark:border-rose-800': task.status === 'failed',
                    }"
                  >
                    <span
                      class="w-1.5 h-1.5 rounded-full"
                      :class="{
                        'bg-emerald-500 animate-pulse': task.status === 'pending' || task.status === 'processing' || (task.status as string) === 'running',
                        'bg-indigo-500': task.status === 'completed',
                        'bg-rose-500': task.status === 'failed',
                      }"
                    />
                    <span>{{ task.status === 'completed' ? '已完结' : (task.status === 'failed' ? '异常' : '追更中') }}</span>
                  </span>
                </div>

                <!-- 权威元数据胶囊行：年份 + TMDB 认证 + 账号 -->
                <div class="flex flex-wrap items-center gap-1.5 text-[10px]">
                  <span
                    v-if="getTaskYear(task)"
                    class="px-1.5 py-0.5 font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 rounded"
                  >
                    {{ getTaskYear(task) }} 年
                  </span>
                  <span
                    v-if="task.tmdbId"
                    class="px-1.5 py-0.5 font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 border border-emerald-200/60 dark:border-emerald-800/60 rounded flex items-center gap-0.5"
                  >
                    <ShieldCheck class="w-3 h-3" />
                    <span>TMDB: {{ task.tmdbId }}</span>
                  </span>
                  <span
                    v-else
                    class="px-1.5 py-0.5 font-semibold bg-sky-50 dark:bg-sky-950/60 text-sky-600 dark:text-sky-400 border border-sky-200/60 dark:border-sky-800/60 rounded flex items-center gap-0.5"
                  >
                    <HardDrive class="w-3 h-3" />
                    <span>纯云盘同步</span>
                  </span>
                  <span class="px-1.5 py-0.5 bg-slate-100 dark:bg-slate-800 text-slate-500 rounded">
                    账号: {{ task.account?.username || '默认' }}
                  </span>
                  <span
                    v-if="isTaskInStaging(task)"
                    class="px-1.5 py-0.5 font-semibold bg-emerald-100 dark:bg-emerald-900/60 text-emerald-700 dark:text-emerald-300 rounded"
                  >
                    暂存区
                  </span>
                </div>
              </div>

              <!-- 分享源紧凑收纳（消灭丑陋的长 URL 噪音） -->
              <div class="flex items-center gap-2 text-[11px] text-slate-400 pt-1">
                <a
                  :href="task.shareLink || task.shareUrl"
                  target="_blank"
                  rel="noreferrer"
                  class="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline font-medium cursor-pointer"
                  title="在新窗口打开 139 分享页面"
                >
                  <ExternalLink class="w-3 h-3 shrink-0" />
                  <span>139 分享源</span>
                </a>
                <span v-if="task.accessCode" class="text-[10px] text-slate-400 font-mono">
                  码: {{ task.accessCode }}
                </span>
                <button
                  type="button"
                  class="p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                  title="复制分享链接"
                  @click="copyTaskLink(task)"
                >
                  <Copy class="w-2.5 h-2.5" />
                </button>
              </div>
            </div>
          </div>

          <!-- 卡片中部：核心指标看板 (Hero Metrics Block，重点一目了然！) -->
          <div class="space-y-2.5 p-3 rounded-xl bg-slate-50/80 dark:bg-slate-800/50 border border-slate-200/70 dark:border-slate-700/60 text-xs">
            <!-- 核心焦点：追更集数大指标 -->
            <div class="flex items-baseline justify-between">
              <div class="flex items-baseline gap-2">
                <span class="text-[11px] font-semibold text-slate-500">已转存进度</span>
                <span class="text-xl font-extrabold font-mono text-slate-900 dark:text-white tracking-tight">
                  第 {{ task.currentEpisodes || 0 }} 集
                </span>
              </div>
              <div class="text-xs font-mono">
                <span v-if="task.totalEpisodes && task.totalEpisodes > 0" class="text-slate-500 dark:text-slate-400 font-medium">
                  共 {{ task.totalEpisodes }} 集 ({{ Math.min(100, Math.round(((task.currentEpisodes || 0) / task.totalEpisodes) * 100)) }}%)
                </span>
                <span v-else class="text-emerald-600 dark:text-emerald-400 font-semibold text-[11px]">
                  连载追更中
                </span>
              </div>
            </div>

            <!-- 进度条（有总集数时渲染） -->
            <div
              v-if="task.totalEpisodes && task.totalEpisodes > 0"
              class="w-full bg-slate-200/80 dark:bg-slate-700/80 h-1.5 rounded-full overflow-hidden"
            >
              <div
                class="bg-gradient-to-r from-blue-500 to-indigo-500 h-full rounded-full transition-all"
                :style="{
                  width: `${Math.min(100, Math.round(((task.currentEpisodes || 0) / task.totalEpisodes) * 100))}%`,
                }"
              />
            </div>

            <!-- 调度频率与上次更新 -->
            <div class="flex items-center justify-between text-[11px] text-slate-400 pt-1.5 border-t border-slate-200/50 dark:border-slate-700/40">
              <span class="flex items-center gap-1">
                <Clock class="w-3 h-3 text-slate-400 shrink-0" />
                <span>{{ formatCron(task.cronExpression) }}</span>
              </span>
              <span>上次: {{ formatDateTime(task.lastCheckTime) }}</span>
            </div>

            <!-- 异常气泡提示 -->
            <div
              v-if="task.lastError && task.lastError.trim()"
              class="p-2 rounded bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/80 text-[11px] text-rose-600 dark:text-rose-400 flex items-start gap-1.5"
            >
              <AlertTriangle class="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span class="truncate flex-1" :title="task.lastError">{{ task.lastError }}</span>
            </div>
          </div>
        </div>

        <!-- 卡片底部：原位操作栏与零弹窗确认胶囊 -->
        <div class="pt-3 mt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
          <!-- 原位删除确认胶囊 (零弹窗体验) -->
          <div
            v-if="deletingTaskId === task.id"
            class="w-full flex items-center justify-between p-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/60 border border-rose-200 dark:border-rose-800"
          >
            <div class="flex items-center gap-1.5 text-xs text-rose-700 dark:text-rose-300 pl-1">
              <span class="font-bold">确认删除此追更任务？</span>
              <label class="flex items-center gap-1 cursor-pointer text-[10px] text-slate-500">
                <input v-model="deleteCloudFiles" type="checkbox" class="rounded text-rose-600" />
                <span>连带删除网盘文件</span>
              </label>
            </div>
            <div class="flex items-center gap-1">
              <button
                type="button"
                class="px-2 py-0.5 rounded text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800 cursor-pointer"
                @click="cancelDeleteTask"
              >
                取消
              </button>
              <button
                type="button"
                class="px-2.5 py-0.5 rounded text-[11px] font-bold bg-rose-600 hover:bg-rose-700 text-white cursor-pointer"
                @click="confirmDeleteTask(task.id)"
              >
                确认删除
              </button>
            </div>
          </div>

          <!-- 原位重置进度确认胶囊 (零弹窗体验) -->
          <div
            v-else-if="resettingTaskId === task.id"
            class="w-full flex items-center justify-between p-1.5 rounded-lg bg-amber-50 dark:bg-amber-950/60 border border-amber-200 dark:border-amber-800"
          >
            <span class="text-xs text-amber-800 dark:text-amber-300 font-bold pl-1">
              重置当前进度为 0 集并重新追更？
            </span>
            <div class="flex items-center gap-1">
              <button
                type="button"
                class="px-2 py-0.5 rounded text-[11px] text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800 cursor-pointer"
                @click="cancelResetProgress"
              >
                取消
              </button>
              <button
                type="button"
                class="px-2.5 py-0.5 rounded text-[11px] font-bold bg-amber-600 hover:bg-amber-700 text-white cursor-pointer"
                @click="confirmResetProgress(task)"
              >
                确认重置
              </button>
            </div>
          </div>

          <!-- 常态操作工具栏 -->
          <template v-else>
            <div class="flex items-center gap-1.5">
              <!-- 立即转存按钮 -->
              <button
                type="button"
                class="btn-default text-xs h-8 px-2.5 flex items-center gap-1 cursor-pointer"
                :disabled="executingMap[task.id]"
                title="立即发起一次云盘转存"
                @click="handleExecuteTask(task)"
              >
                <RefreshCw v-if="executingMap[task.id]" class="w-3.5 h-3.5 animate-spin text-blue-500" />
                <Play v-else class="w-3.5 h-3.5 text-blue-500 fill-current" />
                <span>{{ executingMap[task.id] ? '执行中...' : '立即转存' }}</span>
              </button>

              <!-- 重置进度按钮 -->
              <button
                type="button"
                class="p-1.5 rounded-lg text-slate-400 hover:text-amber-600 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                title="重置追更进度"
                @click="startResetProgress(task)"
              >
                <RotateCcw class="w-3.5 h-3.5" />
              </button>
            </div>

            <div class="flex items-center gap-1">
              <!-- 编辑任务按钮 -->
              <button
                type="button"
                class="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                title="编辑追更配置"
                @click="openInlineEditForm(task)"
              >
                <Edit3 class="w-3.5 h-3.5" />
              </button>

              <!-- 删除任务按钮 -->
              <button
                type="button"
                class="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                title="删除任务"
                @click="startDeleteTask(task.id)"
              >
                <Trash2 class="w-3.5 h-3.5" />
              </button>
            </div>
          </template>
        </div>
      </div>
    </div>
    <!-- 云盘目标目录选择器弹窗（纯云盘同步模式） -->
    <FolderTreeSelector
      v-model="showFolderSelector"
      :account-id="form.accountId"
      :accounts="accounts"
      title="选择云盘保存目标目录"
      @select="handleFolderSelected"
    />
  </div>
</template>

<style scoped>
@keyframes fadeIn {
  from {
    opacity: 0;
    transform: translateY(-8px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.animate-fadeIn {
  animation: fadeIn 0.25s ease-out forwards;
}
</style>

