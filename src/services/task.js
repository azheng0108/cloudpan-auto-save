const { In, IsNull, Or } = require('typeorm');
const { Cloud139Service } = require('./cloud139');
const { MessageUtil } = require('./message');
const { logTaskEvent } = require('../utils/logUtils');
const ConfigService = require('./ConfigService');
const { CreateTaskDto } = require('../dto/TaskDto');
const { TaskCompleteEventDto } = require('../dto/TaskCompleteEventDto');
const { SchedulerService } = require('./scheduler');

const path = require('path');
const { EventService } = require('./eventService');
const { TaskEventHandler } = require('./taskEventHandler');
const harmonizedFilter = require('../utils/BloomFilter');
const { processCloud139Task } = require('./cloud139TaskProcessor');
const { TaskNamingService } = require('./taskNamingService');
const { TaskParserService } = require('./taskParserService');
const { TaskRetryService } = require('./taskRetryService');
const { TaskStorageService } = require('./taskStorageService');
const TaskErrorService = require('./taskErrorService');
const { RecognitionEngine } = require('./RecognitionEngine');

class TaskService {
    constructor(taskRepo, accountRepo, transferredFileRepo, taskErrorRepo) {
        this.taskRepo = taskRepo;
        this.accountRepo = accountRepo;
        this.transferredFileRepo = transferredFileRepo || null;
        this.taskErrorRepo = taskErrorRepo || null;
        this.messageUtil = new MessageUtil();
        this.eventService = EventService.getInstance();
        this.taskNamingService = new TaskNamingService();
        this.taskParserService = new TaskParserService();
        this.taskRetryService = new TaskRetryService(this);
        this.taskStorageService = new TaskStorageService(this);
        this.taskErrorService = taskErrorRepo ? new TaskErrorService(taskErrorRepo, { messageUtil: this.messageUtil }) : null;
        /** @type {Set<number|string>} 记录当前进程内正在执行的任务，避免并发回写状态 */
        this.runningTaskIds = new Set();
        // 如果还没有taskComplete事件的监听器，则添加
        if (!this.eventService.hasListeners('taskComplete')) {
            const taskEventHandler = new TaskEventHandler(this.messageUtil);
            this.eventService.on('taskComplete', async (eventDto) => {
                eventDto.taskService = this;
                eventDto.taskRepo = this.taskRepo;
                taskEventHandler.handle(eventDto);
            });
        }
    }

    // 创建任务的基础配置
    _createTaskConfig(taskDto, shareInfo, realFolder, resourceName, currentEpisodes = 0, shareFolderId = null, shareFolderName = "") {
        return {
            accountId: taskDto.accountId,
            shareLink: taskDto.shareLink,
            targetFolderId: taskDto.targetFolderId,
            realFolderId:realFolder.id,
            realFolderName:realFolder.name,
            status: 'pending',
            totalEpisodes: taskDto.totalEpisodes,
            resourceName,
            currentEpisodes,
            shareFileId: shareInfo.fileId,
            shareFolderId: shareFolderId || shareInfo.fileId,
            shareFolderName,
            shareId: shareInfo.shareId,
            shareMode: shareInfo.shareMode,
            accessCode: taskDto.accessCode,
            matchPattern: taskDto.matchPattern,
            matchOperator: taskDto.matchOperator,
            matchValue: taskDto.matchValue,
            remark: taskDto.remark,
            realRootFolderId: taskDto.realRootFolderId,
            enableCron: taskDto.enableCron,
            cronExpression: taskDto.cronExpression,
            sourceRegex: taskDto.sourceRegex,
            targetRegex: taskDto.targetRegex,
            movieRenameFormat: taskDto.movieRenameFormat || '',
            tvRenameFormat: taskDto.tvRenameFormat || '',
            isFolder: taskDto.isFolder,
            disableRename: taskDto.disableRename ?? null,
            tmdbId: taskDto.tmdbId || null,
            videoType: taskDto.videoType || 'tv',
            enableTaskScraper: taskDto.enableTaskScraper ?? null,
        };
    }

    // 创建新任务
    async createTask(params) {
        const taskDto = new CreateTaskDto(params);
        taskDto.validate();
        // 获取分享信息
        const account = await this.accountRepo.findOneBy({ id: taskDto.accountId });
        if (!account) throw new Error('账号不存在');

        // Cloud139 分支 — 先从分享文本中提取纯 URL 和访问码
        const parsed = this.taskParserService.extractCloud139ShareText(taskDto.shareLink);
        if (parsed) {
            taskDto.shareLink = parsed.url;
            if (parsed.passwd && !taskDto.accessCode) taskDto.accessCode = parsed.passwd;
        }
        return await this._createCloud139Tasks(params, account, taskDto);
    }
    async increaseShareFileAccessCount(cloud139, shareId) {
        // no-op for cloud139
    }
    // 删除任务
    async deleteTask(taskId, deleteCloud) {
        return this.taskStorageService.deleteTask(taskId, deleteCloud);
    }

    // 批量删除
    async deleteTasks(taskIds, deleteCloud) {
        return this.taskStorageService.deleteTasks(taskIds, deleteCloud);
    }

    // cloud139 自动重建目标目录
    async _autoCreateFolder139(cloud139, task) {
        // 检查 targetFolderId 是否存在
        const targetCheck = await cloud139.listDiskDir(task.targetFolderId).catch((error) => {
            if (Cloud139Service.isAuthFailure(error)) throw error;
            return null;
        });
        if (!targetCheck) {
            throw new Error('保存目录不存在，无法自动创建目录');
        }

        // 平铺暂存模式：直接复用目标目录，不创建嵌套目录
        if (task.realRootFolderId === task.targetFolderId) {
            task.realFolderId = task.targetFolderId;
            await this.taskRepo.save(task);
            logTaskEvent('[139] 任务目标为暂存区平铺模式，复用暂存区根目录');
            return;
        }

        // 重建 realRootFolderId（如果不存在）
        const rootCheck = await cloud139.listDiskDir(task.realRootFolderId).catch((error) => {
            if (Cloud139Service.isAuthFailure(error)) throw error;
            return null;
        });
        if (!rootCheck) {
            const rootFolderName = task.resourceName;
            logTaskEvent(`[139] 正在创建根目录: ${rootFolderName}`);
            const created = await cloud139.createFolderHcy(task.targetFolderId, rootFolderName);
            if (!created?.fileId) throw new Error('创建根目录失败');
            task.realRootFolderId = created.fileId;
            logTaskEvent(`[139] 根目录创建成功: ${rootFolderName} (${task.realRootFolderId})`);
        }

        // 重建 realFolderId（子目录任务）
        // root-files 任务的 realFolderId 应始终等于 realRootFolderId（不需要子目录）。
        // 旧版任务可能将 realFolderId 错误地指向 'root-files' 子目录，此处统一修正。
        const normalizedShareFolderName = String(task.shareFolderName || '').trim();
        const isRootLikeTask = !task.shareFolderId || task.shareFolderId === 'root' || task.shareFolderId === '-1' || task.shareFolderId === -1 || task.shareFolderId === 'root-files';
        if (task.shareFolderId === 'root-files' || isRootLikeTask || !normalizedShareFolderName) {
            // 根任务/散文件任务或目录名为空时，不应创建子目录，直接复用根目录避免 139 报“文件名称不符合标准”。
            if (!normalizedShareFolderName && !isRootLikeTask) {
                logTaskEvent('[139] 子目录名为空，跳过子目录创建并复用根目录');
            }
            task.realFolderId = task.realRootFolderId;
        } else if (task.realFolderId !== task.realRootFolderId) {
            logTaskEvent(`[139] 正在创建子目录: ${normalizedShareFolderName}`);
            const created = await cloud139.createFolderHcy(task.realRootFolderId, normalizedShareFolderName);
            if (!created?.fileId) throw new Error('创建子目录失败');
            task.realFolderId = created.fileId;
            logTaskEvent(`[139] 子目录创建成功: ${normalizedShareFolderName} (${task.realFolderId})`);
        } else {
            task.realFolderId = task.realRootFolderId;
        }

        await this.taskRepo.save(task);
        logTaskEvent('[139] 目录重建完成');
    }

    /**
     * 将成功转存的文件 ID 写入统一漏斗表，防止重复转存。
     * 使用 INSERT OR IGNORE ，唯一约束冲突时静默跳过。
     */
    async _recordTransferredFiles(taskId, taskInfoList) {
        if (!this.transferredFileRepo || !taskInfoList.length) return 0;
        try {
            const records = taskInfoList.map(info => this.transferredFileRepo.create({
                taskId,
                fileId: String(info.fileId || '').trim(),
                fileName: info.fileName || null,
                md5: info.md5 || null,
            }));
            logTaskEvent(`[已转存DB] 正在保存 ${records.length} 个文件到已转存表...`);
            const result = await this.transferredFileRepo.manager
                .createQueryBuilder()
                .insert()
                .into(this.transferredFileRepo.target)
                .values(records)
                .orIgnore()
                .execute();
            const rawChanges = Number(result?.raw?.changes);
            const rawAffectedRows = Number(result?.raw?.affectedRows);
            const identifierCount = Array.isArray(result?.identifiers) ? result.identifiers.length : 0;
            const insertedCount = Number.isFinite(rawChanges)
                ? rawChanges
                : (Number.isFinite(rawAffectedRows) ? rawAffectedRows : identifierCount);
            logTaskEvent(`✓ [已转存DB] 保存已转存文件记录: 请求 ${records.length} 个，入库 ${insertedCount} 个`);
            return insertedCount;
        } catch (e) {
            logTaskEvent(`⚠️ [已转存DB] 记录已转存文件时出错: ${e.message}`);
            return 0;
        }
    }

    // 执行任务
    async processTask(task) {
        let saveResults = [];
        try {
            if (this.isTaskRunning(task.id)) {
                logTaskEvent(`任务[${task.id}]正在执行中，跳过重复触发`);
                return '';
            }
            this.markTaskRunning(task.id);
            const account = await this.accountRepo.findOneBy({ id: task.accountId });
            if (!account) {
                logTaskEvent(`账号不存在，accountId: ${task.accountId}`);
                throw new Error('账号不存在');
            }
            if (account.isActive === false) {
                task.status = 'pending';
                task.retryCount = 0;
                task.nextRetryTime = null;
                task.lastError = '账号认证失效，任务已暂停，请更新token后自动恢复';
                task.lastCheckTime = new Date();
                await this.taskRepo.save(task);
                logTaskEvent(`账号认证失效，跳过任务执行: taskId=${task.id}, accountId=${task.accountId}`);
                return '';
            }
            task.account = account;
            // Cloud139 处理
            const result = await this._processCloud139Task(task, account);
            saveResults.push(result);
            return saveResults.filter(Boolean).join('\n');
        } catch (error) {
            return await this.taskRetryService.handleTaskFailure(task, error);
        } finally {
            this.markTaskFinished(task.id);
        }
    }

    // 获取所有任务
    async getTasks() {
        return await this.taskRepo.find({
            order: {
                id: 'DESC'
            }
        });
    }

    // 获取待处理任务
    async getPendingTasks(ignore = false, taskIds = [], includeProcessing = false) {
        const conditions = [
            {
                status: 'pending',
                nextRetryTime: null,
                enableSystemProxy: Or(IsNull(), false),
                ...(ignore ? {} : { enableCron: false })
            }
        ];
        if (includeProcessing) {
            conditions.push({
                status: 'processing',
                enableSystemProxy: Or(IsNull(), false),
                ...(ignore ? {} : { enableCron: false })
            });
        }
        const tasks = await this.taskRepo.find({
            relations: {
                account: true
            },
            select: {
                account: {
                    username: true,
                    isActive: true,
                    localStrmPrefix: true,
                    cloudStrmPrefix: true,
                    alistStrmPath: true,
                    alistNativePath: true,
                    rootFolderId: true,
                    embyLibraryPath: true,
                    embyPathReplace: true
                }
            },
            where: [
                ...(taskIds.length > 0 
                    ? [{ id: In(taskIds) }] 
                    : conditions)
            ]
        });

        if (taskIds.length > 0) {
            return tasks;
        }

        const activeTasks = tasks.filter((task) => task.account?.isActive !== false);
        const skippedCount = tasks.length - activeTasks.length;
        if (skippedCount > 0) {
            logTaskEvent(`跳过 ${skippedCount} 个认证失效账号任务，等待用户更新token`);
        }
        return activeTasks;
    }

    /**
     * 判断给定目录 ID 或路径是否落入媒体整理全局暂存区（用于纯云盘同步防撞拦截）
     * @param {string} folderId
     * @param {string} folderPath
     * @returns {{ isStaging: boolean, stagingLabel: string }}
     */
    _checkStagingFolderTarget(folderId = '', folderPath = '') {
        const cmConfig = ConfigService.getConfigValue('channelMonitor') || {};
        const globalStagingId = String(cmConfig.stagingFolderId || '').trim();
        const globalStagingName = String(cmConfig.stagingFolderName || '').trim();
        const normId = String(folderId || '').trim();
        const normPath = this._normalizeDetailPath(folderPath);
        const normStagingPath = this._normalizeDetailPath(globalStagingName);

        const matchById = Boolean(
            globalStagingId &&
            globalStagingId !== '/' &&
            globalStagingId !== '-11' &&
            normId &&
            normId === globalStagingId
        );
        const matchByPath = Boolean(
            normStagingPath &&
            normPath &&
            (normPath === normStagingPath || normPath.startsWith(`${normStagingPath}/`))
        );

        return {
            isStaging: matchById || matchByPath,
            stagingLabel: globalStagingName || globalStagingId || '暂存区',
        };
    }

    // 更新任务
    async updateTask(taskId, updates) {
        const task = await this.taskRepo.findOne({
            where: { id: taskId },
            relations: {
                account: true
            },
            select: {
                account: {
                    username: true,
                    localStrmPrefix: true,
                    cloudStrmPrefix: true,
                    alistStrmPath: true,
                    alistNativePath: true,
                    rootFolderId: true,
                    embyLibraryPath: true,
                    embyPathReplace: true
                }
            }
        });
        if (!task) throw new Error('任务不存在');

        // 只允许更新特定字段
        const allowedFields = ['resourceName', 'targetFolderId', 'realFolderId', 'currentEpisodes', 'totalEpisodes', 'status','realFolderName', 'shareFolderName', 'shareFolderId', 'matchPattern','matchOperator','matchValue','remark', 'enableCron', 'cronExpression', 'sourceRegex', 'targetRegex', 'movieRenameFormat', 'tvRenameFormat', 'disableRename', 'tmdbId', 'videoType', 'enableTaskScraper', 'tmdbContent'];
        for (const field of allowedFields) {
            if (updates[field] !== undefined) {
                if (field === 'resourceName' && updates[field]) {
                    task[field] = RecognitionEngine.sanitizeMediaTitle(updates[field]) || updates[field];
                } else if (field === 'tmdbId') {
                    const normalizedTmdbId = String(updates[field] || '').trim();
                    task[field] = normalizedTmdbId || null;
                } else if (field === 'targetFolderId' || field === 'realFolderId') {
                    const normalizedFolderId = String(updates[field] || '').trim();
                    task[field] = normalizedFolderId === '-11' ? '/' : normalizedFolderId;
                } else {
                    task[field] = updates[field];
                }
            }
        }
        if (updates.enableTaskScraper === false && updates.tmdbId === undefined) {
            // 关闭 TMDB 关联时保留或清空由前端显式控制；此处不强行覆盖，仅确保布尔值落库
            task.enableTaskScraper = false;
        }
        if (updates.posterPath !== undefined) {
            if (!updates.posterPath && !task.tmdbId) {
                task.tmdbContent = '';
            } else {
                let contentObj = {};
                try {
                    if (task.tmdbContent) contentObj = JSON.parse(task.tmdbContent);
                } catch (e) {}
                contentObj.posterPath = updates.posterPath;
                task.tmdbContent = JSON.stringify(contentObj);
            }
        }
        // 如果currentEpisodes和totalEpisodes为null 则设置为0
        if (task.currentEpisodes === null) {
            task.currentEpisodes = 0;
        }
        if (task.totalEpisodes === null) {
            task.totalEpisodes = 0;
        }
        
        // 验证状态值
        const validStatuses = ['pending', 'processing', 'completed', 'failed'];
        if (!validStatuses.includes(task.status)) {
            throw new Error('无效的状态值');
        }

        // 验证数值字段
        if (task.currentEpisodes !== null && task.currentEpisodes < 0) {
            throw new Error('更新数不能为负数');
        }
        if (task.totalEpisodes !== null && task.totalEpisodes < 0) {
            throw new Error('总数不能为负数');
        }
        if (task.enableTaskScraper === false) {
            const stagingCheck = this._checkStagingFolderTarget(
                task.realFolderId || task.targetFolderId,
                task.realFolderName || updates.targetFolder || ''
            );
            if (stagingCheck.isStaging) {
                throw new Error(`纯云盘同步模式禁止保存到媒体整理暂存区（${stagingCheck.stagingLabel}），否则会被自动定时整理接管，请改选其他云盘目录`);
            }
        }
        if (task.matchPattern && !task.matchValue) {
            throw new Error('匹配模式需要提供匹配值');
        }
        const newTask = await this.taskRepo.save(task)
        SchedulerService.removeTaskJob(task.id)
        if (task.enableCron && task.cronExpression) {
            SchedulerService.saveTaskJob(newTask, this)
        }
        return newTask;
    }

    /**
     * 从文件名中自动解析影视元数据，用于 Jinja2 模板渲染
     * 支持变量: title, year, season, episode, season_episode, part,
     *           videoFormat, videoSource, videoCodec, audioCodec, fileExt
     */
    _parseMediaFileName(filename) {
        return this.taskNamingService.parseMediaFileName(filename);
    }

    /**
     * 使用 nunjucks 渲染 Jinja2 模板
     */
    _renderJinjaTemplate(template, vars) {
        return this.taskNamingService.renderJinjaTemplate(template, vars);
    }

    // 清理文件名中的非法字符
    _sanitizeFileName(fileName) {
        return this.taskNamingService.sanitizeFileName(fileName);
    }

    _parseChineseNumber(raw) {
        return RecognitionEngine.parseChineseNumber(raw);
    }

    _stripSeasonSuffix(text) {
        if (!text) return '';
        return String(text)
            .replace(/[\s\-_·.]*Season[\s\-_·.]*0*\d+\s*$/i, '')
            .replace(/[\s\-_·.]*第\s*[0-9一二三四五六七八九十两〇零]+\s*季\s*$/, '')
            .replace(/[\s\-_·.]*S(?:eason)?[\s\-_·.]*0*\d+\s*$/i, '')
            .trim();
    }

    _isSeasonOnlyText(text) {
        if (!text) return false;
        const normalized = String(text).trim();
        if (!normalized) return false;
        return /^(Season[\s\-_·.]*0*\d+|S(?:eason)?[\s\-_·.]*0*\d+|第\s*[0-9一二三四五六七八九十两〇零]+\s*季)$/i.test(normalized);
    }

    _isMeaningfulShowTitle(title) {
        if (!title) return false;
        const text = String(title).trim();
        if (!text) return false;
        if (this._isSeasonOnlyText(text)) return false;
        if (/^(第\s*\d+\s*[集话]|EP?\s*\d+|E\s*\d+)$/i.test(text)) return false;

        const simplified = text.replace(/[\s\-_.·()\[\]【】（）]/g, '').toLowerCase();
        if (!simplified) return false;
        const junkTokens = new Set(['4k', '1080p', '720p', '2160p', 'webrip', 'webdl', 'bluray', 'hdtv']);
        if (junkTokens.has(simplified)) return false;
        return true;
    }

    /**
     * 从文本中提取季号（如 "Season 2"、"第2季"、"S2" 等）
     * @returns {number|null}
     */
    _inferSeasonFromText(text) {
        if (!text) return null;
        const source = String(text);

        const enMatch = source.match(/Season[\s\-_·.]*0*(\d{1,3})/i);
        if (enMatch) return parseInt(enMatch[1], 10);

        const cnMatch = source.match(/第\s*([0-9一二三四五六七八九十两〇零]{1,4})\s*季/);
        if (cnMatch) {
            const parsed = this._parseChineseNumber(cnMatch[1]);
            if (Number.isInteger(parsed)) return parsed;
        }

        // 独立 S2 / S02 / Season02（不跟 E 的情况）
        const sMatch = source.match(/\bS(?:eason)?[\s\-_·.]*0*(\d{1,3})\b(?!\s*[Ee]\d)/i);
        if (sMatch) return parseInt(sMatch[1], 10);

        // 2x16 形式可提取季号
        const xMatch = source.match(/\b(\d{1,2})\s*[xX]\s*\d{1,3}\b/);
        if (xMatch) return parseInt(xMatch[1], 10);
        return null;
    }

    /**
     * 从目录名中剥离季号后缀，获取纯剧名。
     * 如 "成何体统 Season 2" → "成何体统"，"Season 2" → null
     * @returns {string|null}
     */
    _extractShowTitle(text) {
        if (!text) return null;
        const parts = String(text)
            .split(/[\\/]+/)
            .map((item) => item.trim())
            .filter(Boolean);
        if (parts.length === 0) return null;

        // 若最后一级是 Season 2 / S02 / 第2季，优先使用前一级作为剧名
        if (parts.length >= 2 && this._isSeasonOnlyText(parts[parts.length - 1])) {
            const previous = this._stripSeasonSuffix(parts[parts.length - 2]);
            if (this._isMeaningfulShowTitle(previous)) return previous;
        }

        // 逆序尝试每个层级，找到第一个有意义的标题
        for (let i = parts.length - 1; i >= 0; i -= 1) {
            const candidate = this._stripSeasonSuffix(parts[i]);
            if (this._isMeaningfulShowTitle(candidate)) {
                return candidate;
            }
        }
        return null;
    }

    _inferTaskSeasonHint(task) {
        return this._inferSeasonFromText(task?.shareFolderName)
            || this._inferSeasonFromText(task?.resourceName)
            || this._inferSeasonFromText(task?.realFolderName)
            || null;
    }

    _inferTaskShowTitle(task) {
        return this._extractShowTitle(task?.shareFolderName)
            || this._extractShowTitle(task?.resourceName)
            || this._extractShowTitle(task?.realFolderName)
            || null;
    }

    // 自动重命名（cloud139）
    // 优先级：Jinja2 模板 > 正则替换。仅处理本次增量 fileList。
    async autoRename(task, fileList = []) {
        const files = Array.isArray(fileList) ? fileList : [];
        if (files.length === 0) {
            logTaskEvent(`自动重命名跳过 [任务 ${task?.id}]: 文件列表为空`);
            return [];
        }

        if (task?.enableTaskScraper === true || Boolean(task?.tmdbId)) {
            logTaskEvent(`自动重命名跳过 [任务 ${task?.id}]: 已启用 TMDB 工业级归档引擎，由整理引擎统一执行规范重命名与洗版`);
            return files;
        }

        // 任务级显式禁用：跳过，不回落到全局模板
        if (task?.disableRename === true) {
            logTaskEvent(`自动重命名跳过 [任务 ${task?.id}]: 任务已禁用自动命名`);
            return files;
        }

        const taskMovieTemplate = String(task?.movieRenameFormat || '').trim();
        const taskTvTemplate = String(task?.tvRenameFormat || '').trim();
        const globalMovieTemplate = String(ConfigService.getConfigValue('tmdb.movieRenameFormat') || '').trim();
        const globalTvTemplate = String(ConfigService.getConfigValue('tmdb.tvRenameFormat') || '').trim();
        const movieTemplate = taskMovieTemplate || globalMovieTemplate;
        const tvTemplate = taskTvTemplate || globalTvTemplate;

        const sourceRegex = String(task?.sourceRegex || '').trim();
        const targetRegex = String(task?.targetRegex || '');
        const useRegex = !!(sourceRegex && targetRegex !== undefined);
        const useTemplate = !useRegex && !!(movieTemplate || tvTemplate);
        const useStandardNaming = !useRegex && !useTemplate;

        // 从任务/目录名中推断季号和剧名，用于补全文件名缺失的信息
        const taskSeasonHint = this._inferTaskSeasonHint(task);
        const taskShowTitle = this._inferTaskShowTitle(task);

        const account = task.account || await this._getAccountById(task.accountId);
        if (!account) {
            logTaskEvent(`自动重命名跳过 [任务 ${task?.id}]: 账号不存在`);
            return files;
        }

        const cloud139 = Cloud139Service.getInstance(account);
        const updatedFiles = [];
        const renamedNames = [];
        let renamedCount = 0;
        let skippedCount = 0;
        let failedCount = 0;
        let regex = null;

        if (useRegex) {
            try {
                regex = new RegExp(sourceRegex);
            } catch (error) {
                logTaskEvent(`自动重命名跳过 [任务 ${task?.id}]: 正则表达式无效 - ${error.message}`);
                return files;
            }
        }

        for (const file of files) {
            const oldName = String(file?.name || '').trim();
            const fileId = file?.id;
            if (!oldName || !fileId) {
                skippedCount += 1;
                updatedFiles.push(file);
                continue;
            }

            let newName = oldName;

            if (useTemplate) {
                const vars = this._parseMediaFileName(oldName);
                const hasEpisodeKeyInfo = !!(vars.episode && vars.season_episode);

                // 当文件名未携带明确季号时，从任务/目录名中推断并补填
                if (hasEpisodeKeyInfo && vars._seasonInferred && taskSeasonHint !== null) {
                    vars.season = String(taskSeasonHint);
                    vars.season_episode = `S${String(taskSeasonHint).padStart(2, '0')}E${vars.episode.padStart(2, '0')}`;
                }

                // 当文件名解析出的标题为纯集数指示词时（如"第16集"），尝试用任务剧名补填
                const titleIsEpIndicator = !vars.title
                    || /^第\s*\d/.test(vars.title)
                    || vars.title === vars.season_episode;
                if (hasEpisodeKeyInfo && titleIsEpIndicator && taskShowTitle) {
                    vars.title = taskShowTitle;
                }

                const pickedTemplate = vars.season_episode ? tvTemplate : movieTemplate;
                if (!pickedTemplate) {
                    skippedCount += 1;
                    updatedFiles.push(file);
                    continue;
                }
                const rendered = this._renderJinjaTemplate(pickedTemplate, vars);
                if (!rendered) {
                    failedCount += 1;
                    updatedFiles.push(file);
                    continue;
                }
                newName = String(rendered).split('/').pop();
            } else if (regex) {
                newName = oldName.replace(regex, targetRegex);
            } else if (useStandardNaming) {
                const parsed = RecognitionEngine.parseMediaFilename(oldName);
                if (parsed.season_episode && parsed._seasonInferred && taskSeasonHint !== null) {
                    parsed.season = String(taskSeasonHint);
                    parsed.season_episode = `S${String(taskSeasonHint).padStart(2, '0')}E${parsed.episode.padStart(2, '0')}`;
                }
                const titleIsEpIndicator = !parsed.title
                    || /^第\s*\d/.test(parsed.title)
                    || parsed.title === parsed.season_episode;
                if (titleIsEpIndicator && taskShowTitle) {
                    parsed.title = taskShowTitle;
                }
                const ext = parsed.extension || path.extname(oldName);
                const standard = RecognitionEngine.buildStandardTargetName(parsed, ext);
                newName = standard.filename;
            }

            newName = this._sanitizeFileName(newName || '');
            if (!newName || newName === oldName) {
                skippedCount += 1;
                updatedFiles.push(file);
                continue;
            }

            try {
                const renameResult = await cloud139.renameFile(fileId, newName);
                if (renameResult && renameResult.res_code === 0) {
                    renamedCount += 1;
                    renamedNames.push(newName);
                    updatedFiles.push({ ...file, name: newName });
                } else {
                    failedCount += 1;
                    updatedFiles.push(file);
                }
            } catch (error) {
                failedCount += 1;
                logTaskEvent(`重命名失败 [任务 ${task?.id}]: ${oldName} - ${error.message}`);
                updatedFiles.push(file);
            }
        }

        const modeLabel = useTemplate ? '命名模板' : useRegex ? '正则替换' : '139规范洗版';
        logTaskEvent(
            `自动重命名完成 [任务 ${task?.id}]: ${modeLabel}，重命名 ${renamedCount} 个，跳过 ${skippedCount} 个，失败 ${failedCount} 个`
        );
        if (renamedCount > 0) {
            const lines = renamedNames.map((name, idx) =>
                (idx < renamedNames.length - 1 ? '  ├─ ' : '  └─ ') + name
            );
            logTaskEvent(`重命名结果:\n${lines.join('\n')}`);
        }
        return updatedFiles;
    }

    // 执行所有任务
    async processAllTasks(ignore = false, taskIds = []) {
        const tasks = await this.getPendingTasks(ignore, taskIds, false);
        if (tasks.length === 0) {
            // 查询全部任务数，帮助排查"为何没有待处理任务"
            const allTasks = await this.taskRepo.find({ select: { id: true, status: true, enableCron: true, nextRetryTime: true, resourceName: true } });
            const total = allTasks.length;
            const skippedCron = allTasks.filter(t => t.enableCron && t.status === 'pending').length;
            const skippedRetry = allTasks.filter(t => t.nextRetryTime !== null && t.status === 'pending').length;
            const completed = allTasks.filter(t => t.status === 'completed').length;
            const failed = allTasks.filter(t => t.status === 'failed').length;
            logTaskEvent(`没有待处理的任务（共 ${total} 个任务：完结 ${completed}，失败 ${failed}，跳过-独立定时 ${skippedCron}，跳过-等待重试 ${skippedRetry}）`);
            return;
        }
        const total = tasks.length;
        let saveResults = [];
        logTaskEvent(`════════ 开始批量检查（共 ${total} 个任务）════════`);
        for (let i = 0; i < tasks.length; i++) {
            const task = tasks[i];
            // root-files 任务显示为 "[散文件]" 标签，避免拼出 "test/root-files" 误导日志
            const taskName = (task.shareFolderId === 'root-files')
                ? `${task.resourceName || '未知'} [散文件]`
                : task.shareFolderName
                    ? (task.resourceName + '/' + task.shareFolderName)
                    : task.resourceName || '未知';
            logTaskEvent(`── [${i + 1}/${total}] ${taskName} ──`);
            try {
                const result = await this.processTask(task);
                if (result) {
                    saveResults.push(result);
                }
            } catch (error) {
                logTaskEvent(`[任务 ${task.id}] 执行失败: ${error.message}`);
            } finally {
                logTaskEvent(`[任务 ${task.id}] 执行完成`);
            }
            // 任务间隔 500ms，多任务时追加空行分隔
            await new Promise(resolve => setTimeout(resolve, 500));
            if (i < tasks.length - 1) {
                logTaskEvent('');
            }
        }
        if (saveResults.length > 0) {
            this.messageUtil.sendMessage(saveResults.join('\n\n'));
        }
        logTaskEvent(`════════ 批量检查完成 ════════`);
        return saveResults;
    }
    // 处理匹配模式
    _handleMatchMode(task, file) {
        if (!task.matchPattern || !task.matchValue) {
            return true;
        } 
        const matchPattern = task.matchPattern;
        const matchOperator = task.matchOperator; // lt eq gt
        const matchValue = task.matchValue;
        const regex = new RegExp(matchPattern);
        // 根据正则表达式提取文件名中匹配上的值 然后根据matchOperator判断是否匹配
        const match = file.name.match(regex);
        if (match) {
            const matchResult = match[0];
            const values = this._handleMatchValue(matchOperator, matchResult, matchValue);
            if (matchOperator === 'lt' && values[0] < values[1]) {
                return true;
            }
            if (matchOperator === 'eq' && values[0] === values[1]) {
                return true;
            }
            if (matchOperator === 'gt' && values[0] > values[1]) {
                return true;
            }
            if (matchOperator === 'contains' && matchResult.includes(matchValue)) {
                return true;
            }
            if (matchOperator === 'notContains' && !matchResult.includes(matchValue)) {
                return true;
            }
        }
        return false;
    }

    // 根据matchOperator判断值是否要转换为数字
    _handleMatchValue(matchOperator, matchResult, matchValue) {    
        if (matchOperator === 'lt' || matchOperator === 'gt') {
            return [parseFloat(matchResult), parseFloat(matchValue)];
        }
        return [matchResult, matchValue];
    }

    async processRetryTasks() {
        return this.taskRetryService.processRetryTasks();
    }

    // 校验文件后缀
    _checkFileSuffix(file,enableOnlySaveMedia, mediaSuffixs) {
        // 获取文件后缀
        const fileExt = '.' + file.name.split('.').pop().toLowerCase();
        const isMedia = mediaSuffixs.includes(fileExt)
        // 如果启用了只保存媒体文件, 则检查文件后缀是否在配置中
        if (enableOnlySaveMedia && !isMedia) {
            return false
        }
        return true
    }
    // 根据realRootFolderId获取根目录
    async getRootFolder(task) {
        return this.taskStorageService.getRootFolder(task);
    }

    // 根据accountId获取账号
    async _getAccountById(accountId) {
        return await this.accountRepo.findOne({
            where: {
                id: accountId
            }
        })
    }

    /**
     * 处理移动云盘（cloud139）任务转存
     * 调用 share-kd-njs 接口，无需 mcloud-sign
     */
    async _processCloud139Task(task, account) {
        return processCloud139Task(this, task, account);
    }

    /**
     * 创建移动云盘（cloud139）转存任务
     */
    /**
     * 在 139 云盘指定目录下按名称查找子目录，返回匹配的 catalogID；未找到返回 null。
     * @param {Cloud139Service} cloud139
     * @param {string} parentCatalogID - 父目录 ID
     * @param {string} folderName - 要查找的目录名
     * @returns {Promise<string|null>}
     */
    /**
     * 在 parentCatalogID 目录下按名称查找子文件夹，返回其 fileId，找不到返回 null。
     *
     * 原实现使用 listDiskDir（每页仅 100 条、无分页），当目录下子文件夹数量超过 100 时
     * 无法找到已有同名目录，最终调 createFolderHcy，139 API 会自动给新建目录追加时间戳
     * 和随机后缀（如 _20260313_000440_1795），导致同名目录不断堆积。
     *
     * 现改用 cloud139.findFolderByName 分页遍历所有子目录，彻底解决此问题。
     */
    async _findMatchingFolder139(cloud139, parentCatalogID, folderName) {
        if (!parentCatalogID || parentCatalogID === '-1' || parentCatalogID === 'root') return null;
        try {
            const fileId = await cloud139.findFolderByName(parentCatalogID, folderName);
            if (fileId) {
                logTaskEvent(`[139] 在目标目录下找到匹配子目录: "${folderName}" (${fileId})`);
                return fileId;
            }
        } catch (e) {
            logTaskEvent(`[139] 搜索子目录失败: ${e.message}`);
        }
        logTaskEvent(`[139] 目标目录下未找到 "${folderName}"，将新建`);
        return null;
    }

    /**
     * 通过路径字符串从根目录逐层查找目录，返回最终目录的 HCY fileId。
     * 不创建目录，仅查找。若任意一层不存在则抛出错误。
     * @param {object} cloud139
     * @param {string} folderPath - 如 "media/Downloads" 或 "123"
     * @returns {Promise<string>} HCY fileId
     */
    async _resolveCloud139FolderByPath(cloud139, folderPath) {
        const segments = (folderPath || '').replace(/^[\/]|[\/]$/g, '').split(/[\/]/).filter(Boolean);
        if (segments.length === 0) return '/';
        let currentId = '/';
        for (const seg of segments) {
            const result = await cloud139.listDiskDir(currentId).catch((error) => {
                if (Cloud139Service.isAuthFailure(error)) throw error;
                return null;
            });
            if (!result) throw new Error(`无法列出目录 "${currentId}"`);
            const match = result.items.find(f => f.type === 'folder' && f.name.trim() === seg.trim());
            if (!match) throw new Error(`路径 "${folderPath}" 中的目录 "${seg}" 不存在`);
            currentId = match.fileId;
        }
        return currentId;
    }

    _normalizeSegment(value) {
        return String(value || '').trim().replace(/^[\\/]+|[\\/]+$/g, '');
    }

    _normalizeDetailPath(value) {
        return String(value || '')
            .replace(/\\/g, '/')
            .split('/')
            .map(part => part.trim())
            .filter(Boolean)
            .join('/');
    }

    _getPathTail(folderPath) {
        const normalized = String(folderPath || '').trim().replace(/[\\/]+$/g, '');
        if (!normalized) return '';
        const parts = normalized.split(/[\\/]/).filter(Boolean);
        return parts.length ? parts[parts.length - 1].trim() : '';
    }

    _shouldReuseTargetFolder(targetFolderPath, folderName) {
        const baseTail = this._normalizeSegment(this._getPathTail(targetFolderPath));
        const folder = this._normalizeSegment(folderName);
        return !!baseTail && !!folder && baseTail === folder;
    }

    _joinFolderPath(basePath, folderName) {
        const base = String(basePath || '').trim();
        const name = String(folderName || '').trim();
        if (!base) return name;
        if (!name) return base;
        if (this._shouldReuseTargetFolder(base, name)) {
            return base;
        }
        return path.join(base, name);
    }

    /** 根据 catalogMap 计算 caID 相对于根目录的路径片段，如 ['G'] 表示 root/G */
    _getCatalogPathSegments(caID, rootCaID, catalogMap) {
        const rootStr = String(rootCaID);
        const segments = [];
        let current = String(caID);
        while (current !== rootStr && current !== 'root') {
            const entry = catalogMap[current];
            if (!entry) break;
            segments.unshift(entry.name);
            current = entry.parentCaID;
        }
        return segments;
    }

    /** 沿 pathSegments 逐层查找或创建子目录，返回最终目录 ID */
    async _ensureCloud139FolderPath(cloud139, baseFolderId, pathSegments) {
        let currentId = baseFolderId;
        for (const seg of pathSegments) {
            const found = await this._findMatchingFolder139(cloud139, currentId, seg);
            if (found) {
                currentId = found;
            } else {
                const created = await cloud139.createFolderHcy(currentId, seg);
                if (!created?.fileId) throw new Error(`创建子目录 "${seg}" 失败`);
                currentId = created.fileId;
            }
        }
        return currentId;
    }

    async _createCloud139Tasks(params, account, taskDto) {
        const cloud139 = Cloud139Service.getInstance(account);
        const resolvedInput = await this.taskParserService.resolveCloud139ShareInput(
            cloud139,
            taskDto.shareLink,
            taskDto.accessCode
        );
        const { linkID, passwd: effectivePasswd, shareUrl, resolvedName } = resolvedInput;
        if (shareUrl) {
            taskDto.shareLink = shareUrl;
        }
        if (effectivePasswd && !taskDto.accessCode) {
            taskDto.accessCode = effectivePasswd;
        }

        // 获取分享根目录信息
        const rootInfo = await cloud139.listShareDir(linkID, effectivePasswd, 'root');
        if (!rootInfo) throw new Error('获取分享信息失败');

        // 若 root 只有一个文件夹且无文件，实际内容在该文件夹内；
        // 用该文件夹名作为 linkName，并从其子目录列表查找 selectedFolders
        let folderListForLookup = rootInfo.folderList ?? [];
        {
            const rootFiles = rootInfo.fileList ?? [];
            if (folderListForLookup.length === 1 && rootFiles.length === 0) {
                const singleFolderID = folderListForLookup[0].catalogID ?? folderListForLookup[0].caID;
                const childInfo = await cloud139.listShareDir(linkID, effectivePasswd, singleFolderID);
                folderListForLookup = childInfo?.folderList ?? [];
            }
        }

        const rawLinkName = rootInfo.linkName || resolvedName || linkID;
        const linkName = RecognitionEngine.sanitizeMediaTitle(rawLinkName) || rawLinkName;
        const rawTaskName = taskDto.taskName || taskDto.resourceName || linkName;
        const taskName = RecognitionEngine.sanitizeMediaTitle(rawTaskName) || rawTaskName;
        const tasks = [];
        const selectedFolders = taskDto.selectedFolders || [];
        const normalizedTargetDetailPath = this._normalizeDetailPath(taskDto.targetDetailPath);
        const composedTargetFolderPath = this._joinFolderPath(taskDto.targetFolder || '', normalizedTargetDetailPath);

        let tmdbContent = taskDto.tmdbContent || null;
        let tmdbYear = '';
        if (tmdbContent) {
            try {
                const parsed = JSON.parse(tmdbContent);
                if (parsed.year) tmdbYear = String(parsed.year).trim();
            } catch (_) {}
        }
        if (!tmdbYear && taskDto.year) {
            tmdbYear = String(taskDto.year).trim();
        }
        if (!tmdbYear) {
            tmdbYear = RecognitionEngine.extractYear(rawTaskName) || '';
        }

        if (taskDto.enableTaskScraper === true && !taskDto.tmdbId && taskName && taskName !== 'root') {
            try {
                const { TmdbService } = require('./tmdb');
                const tmdbService = TmdbService.getInstance();
                const videoType = taskDto.videoType || 'tv';
                const searchRes = videoType === 'movie'
                    ? await tmdbService.searchMovie(taskName, tmdbYear || undefined)
                    : await tmdbService.searchTv(taskName, tmdbYear || undefined);
                const firstHit = (searchRes?.results || [])[0];
                if (firstHit && firstHit.id) {
                    taskDto.tmdbId = String(firstHit.id);
                    if (!tmdbYear) {
                        const dateStr = firstHit.first_air_date || firstHit.release_date || '';
                        if (dateStr) tmdbYear = dateStr.slice(0, 4);
                    }
                    if (!tmdbContent) {
                        tmdbContent = JSON.stringify({
                            id: firstHit.id,
                            tmdbId: firstHit.id,
                            title: firstHit.name || firstHit.title || taskName,
                            year: tmdbYear || undefined,
                            posterPath: firstHit.poster_path || '',
                            mediaType: videoType
                        });
                    }
                    logTaskEvent(`[139-TMDB自动补全] 影视剧名 "${taskName}" 自动关联官方 TMDB ID #${firstHit.id} (${firstHit.name || firstHit.title})`);
                }
            } catch (err) {
                logger.warn(`[139-TMDB自动补全] 查片失败: ${err.message}`);
            }
        }

        if (!tmdbContent && (taskDto.posterPath || taskDto.tmdbId)) {
            tmdbContent = JSON.stringify({
                id: taskDto.tmdbId ? (Number(taskDto.tmdbId) || taskDto.tmdbId) : undefined,
                tmdbId: taskDto.tmdbId ? (Number(taskDto.tmdbId) || taskDto.tmdbId) : undefined,
                title: taskName,
                year: tmdbYear || undefined,
                posterPath: taskDto.posterPath || '',
                mediaType: taskDto.videoType || 'tv',
            });
        }

        // 验证目标目录是否可访问；若 fileId 已失效（可能是旧格式 ID），则通过路径重新解析
        let effectiveTargetFolderId = (taskDto.targetFolderId === '-11' || !taskDto.targetFolderId) ? '/' : taskDto.targetFolderId;
        const targetFolderCheck = await cloud139.listDiskDir(effectiveTargetFolderId).catch((error) => {
            if (Cloud139Service.isAuthFailure(error)) throw error;
            return null;
        });
        if (!targetFolderCheck) {
            const folderPath = composedTargetFolderPath || taskDto.targetFolder || '';
            logTaskEvent(`[139] 目标目录 fileId(${effectiveTargetFolderId}) 无效，尝试通过路径 "${folderPath}" 重新解析`);
            try {
                effectiveTargetFolderId = await this._resolveCloud139FolderByPath(cloud139, folderPath);
                logTaskEvent(`[139] 路径解析成功，新 fileId: ${effectiveTargetFolderId}`);
            } catch (resolveErr) {
                if (normalizedTargetDetailPath && taskDto.targetFolder) {
                    const baseFolderPath = taskDto.targetFolder || '';
                    logTaskEvent(`[139] 详细路径未能直接解析，回退基础目录重试: ${baseFolderPath}`);
                    try {
                        effectiveTargetFolderId = await this._resolveCloud139FolderByPath(cloud139, baseFolderPath);
                        logTaskEvent(`[139] 基础目录解析成功，新 fileId: ${effectiveTargetFolderId}`);
                    } catch (baseResolveErr) {
                        throw new Error(`目标目录不存在或已失效，请重新在账号页面设置常用目录（路径: ${folderPath}）`);
                    }
                } else {
                    throw new Error(`目标目录不存在或已失效，请重新在账号页面设置常用目录（路径: ${folderPath}）`);
                }
            }
        }

        if (normalizedTargetDetailPath) {
            const detailSegments = normalizedTargetDetailPath.split('/').filter(Boolean);
            effectiveTargetFolderId = await this._ensureCloud139FolderPath(cloud139, effectiveTargetFolderId, detailSegments);
            logTaskEvent(`[139] 已定位详细路径: ${composedTargetFolderPath} (${effectiveTargetFolderId})`);
        }

        // 严格遵循媒体规范：当具备 TMDB ID 时，作品主文件夹必须以 "{chineseTitle} ({year}) {tmdb-{tmdbId}}" 命名
        let canonicalFolderName = taskName;
        if (taskDto.tmdbId) {
            const hasTmdbTag = /[\{\[](?:tmdb|tmdbid)[-:= ]?\d+[\}\]]/i.test(canonicalFolderName);
            if (!hasTmdbTag) {
                const yearPart = tmdbYear ? ` (${tmdbYear})` : '';
                canonicalFolderName = `${taskName}${yearPart} {tmdb-${taskDto.tmdbId}}`;
            }
        }

        let realRootFolderId;
        let rootRealFolderName;

        const cmConfig = ConfigService.getConfigValue('channelMonitor') || {};
        const globalStagingId = cmConfig.stagingFolderId;
        const stagingCheck = this._checkStagingFolderTarget(
            effectiveTargetFolderId,
            composedTargetFolderPath || taskDto.targetFolder || ''
        );
        const isStagingTarget = stagingCheck.isStaging ||
            (globalStagingId && String(globalStagingId).trim() === String(effectiveTargetFolderId).trim()) ||
            /暂存/i.test(composedTargetFolderPath || taskDto.targetFolder || '');

        if (!taskDto.enableTaskScraper && isStagingTarget) {
            throw new Error(`纯云盘同步模式禁止保存到媒体整理暂存区（${stagingCheck.stagingLabel}），否则会被自动定时整理接管，请改选其他云盘目录`);
        }

        if (isStagingTarget) {
            // 终极架构支柱 1：暂存批次物理隔离与元数据附着，绝对严禁直接平铺灌入暂存区根目录！
            // 必须在暂存区下建立规范命名的独立批次子目录：/临时存放/{chineseTitle} ({year}) {tmdb-{tmdbId}}/
            const batchFolderName = canonicalFolderName;
            const matchedBatchId = await this._findMatchingFolder139(cloud139, effectiveTargetFolderId, batchFolderName);
            if (matchedBatchId) {
                realRootFolderId = matchedBatchId;
                logTaskEvent(`[139-暂存隔离] 使用已有批次隔离子目录: "${batchFolderName}" (${matchedBatchId})`);
            } else {
                logTaskEvent(`[139-暂存隔离] 创建独立批次隔离子目录: "${batchFolderName}" 在 (${effectiveTargetFolderId})`);
                const created = await cloud139.createFolderHcy(effectiveTargetFolderId, batchFolderName);
                if (!created?.fileId) throw new Error(`创建暂存批次隔离目录 "${batchFolderName}" 失败`);
                realRootFolderId = created.fileId;
                logTaskEvent(`[139-暂存隔离] 已创建独立批次隔离子目录: "${batchFolderName}" (${realRootFolderId})`);
            }
            rootRealFolderName = this._joinFolderPath(composedTargetFolderPath || taskDto.targetFolder || '/暂存区', batchFolderName);
        } else {
            const reuseTargetAsRoot = this._shouldReuseTargetFolder(composedTargetFolderPath, canonicalFolderName) ||
                this._shouldReuseTargetFolder(composedTargetFolderPath, taskName);

            // 在目标目录下查找或创建同名根文件夹（与 cloud189 逻辑一致）
            if (reuseTargetAsRoot) {
                realRootFolderId = effectiveTargetFolderId;
                logTaskEvent(`[139] 目标目录末级与任务目录同名，复用目标目录: "${composedTargetFolderPath}" (${realRootFolderId})`);
            } else {
                const matchedRootId = await this._findMatchingFolder139(cloud139, effectiveTargetFolderId, canonicalFolderName) ||
                    await this._findMatchingFolder139(cloud139, effectiveTargetFolderId, taskName);
                if (matchedRootId) {
                    realRootFolderId = matchedRootId;
                    logTaskEvent(`[139] 使用已有目录: "${canonicalFolderName}" (${matchedRootId})`);
                } else {
                    // 目标目录下无同名文件夹，自动创建标准格式主目录
                    logTaskEvent(`[139] 目标目录下无 "${canonicalFolderName}"，自动创建标准格式主目录`);
                    const created = await cloud139.createFolderHcy(effectiveTargetFolderId, canonicalFolderName);
                    if (!created?.fileId) throw new Error(`创建目录 "${canonicalFolderName}" 失败`);
                    realRootFolderId = created.fileId;
                    logTaskEvent(`[139] 已创建根目录: "${canonicalFolderName}" (${realRootFolderId})`);
                }
            }
            rootRealFolderName = this._joinFolderPath(composedTargetFolderPath, canonicalFolderName);
        }

        // 根目录任务（id = -1 或未选择特定子目录）
        const wantsRoot = !selectedFolders.length ||
            selectedFolders.includes('-1') ||
            selectedFolders.includes(-1) ||
            (typeof selectedFolders[0] === 'number' && selectedFolders[0] === -1);

        if (wantsRoot) {
            const task = this.taskRepo.create({
                accountId: taskDto.accountId,
                shareLink: taskDto.shareLink,
                shareId: linkID,
                shareFolderId: 'root',
                shareFolderName: '',
                shareMode: 0,
                targetFolderId: effectiveTargetFolderId,
                realFolderId: realRootFolderId,
                realFolderName: rootRealFolderName,
                realRootFolderId: realRootFolderId,
                parentFileId: effectiveTargetFolderId,
                resourceName: taskName,
                status: 'pending',
                totalEpisodes: taskDto.totalEpisodes,
                currentEpisodes: 0,
                accessCode: effectivePasswd,
                matchPattern: taskDto.matchPattern,
                matchOperator: taskDto.matchOperator,
                matchValue: taskDto.matchValue,
                remark: taskDto.remark,
                enableCron: taskDto.enableCron,
                cronExpression: taskDto.cronExpression,
                sourceRegex: taskDto.sourceRegex,
                targetRegex: taskDto.targetRegex,
                movieRenameFormat: taskDto.movieRenameFormat || '',
                tvRenameFormat: taskDto.tvRenameFormat || '',
                isFolder: true,
                tmdbId: taskDto.tmdbId ? String(taskDto.tmdbId) : null,
                videoType: taskDto.videoType || 'tv',
                enableTaskScraper: Boolean(taskDto.enableTaskScraper),
                tmdbContent: tmdbContent,
            });
            tasks.push(await this.taskRepo.save(task));
        }

        // 子目录任务（针对每个选中的 caID）
        // 若已选根目录，根任务会递归获取所有文件，无需再创建子目录任务（否则会重复转存）
        if (wantsRoot) {
            if (tasks.length === 0) {
                throw new Error('未选择任何目录，请至少选择一个目录');
            }
            if (taskDto.enableCron) {
                for (const task of tasks) {
                    SchedulerService.saveTaskJob(task, this);
                }
            }
            return tasks;
        }

        // 根目录文件任务：用户在「选择子目录」模式下勾选了「根目录文件」选项
        // shareFolderId='root-files' 标记此任务只同步根层直属文件，不递归子目录
        if (selectedFolders.map(String).includes('root-files')) {
            const rootFilesTask = this.taskRepo.create({
                accountId: taskDto.accountId,
                shareLink: taskDto.shareLink,
                shareId: linkID,
                shareFolderId: 'root-files',
                // 空字符串：让卡片只显示 resourceName（taskName），不拼子目录路径
                shareFolderName: '',
                shareMode: 0,
                targetFolderId: effectiveTargetFolderId,
                realFolderId: realRootFolderId,
                realFolderName: rootRealFolderName,
                realRootFolderId: realRootFolderId,
                parentFileId: effectiveTargetFolderId,
                resourceName: taskName,
                status: 'pending',
                totalEpisodes: taskDto.totalEpisodes,
                currentEpisodes: 0,
                accessCode: effectivePasswd,
                matchPattern: taskDto.matchPattern,
                matchOperator: taskDto.matchOperator,
                matchValue: taskDto.matchValue,
                remark: taskDto.remark,
                enableCron: taskDto.enableCron,
                cronExpression: taskDto.cronExpression,
                sourceRegex: taskDto.sourceRegex,
                targetRegex: taskDto.targetRegex,
                movieRenameFormat: taskDto.movieRenameFormat || '',
                tvRenameFormat: taskDto.tvRenameFormat || '',
                isFolder: true,
                tmdbId: taskDto.tmdbId ? String(taskDto.tmdbId) : null,
                videoType: taskDto.videoType || 'tv',
                enableTaskScraper: Boolean(taskDto.enableTaskScraper),
                tmdbContent: tmdbContent,
            });
            tasks.push(await this.taskRepo.save(rootFilesTask));
            logTaskEvent(`[139] 已创建根目录文件任务（仅同步直属文件，不递归子目录）`);
        }

        // 子目录任务循环：排除 '-1' 和 'root-files' 两个特殊标记
        for (const caID of selectedFolders.filter(id => String(id) !== '-1' && String(id) !== 'root-files')) {
            const folder = folderListForLookup.find(f => {
                const id = f.catalogID || f.caID;
                return String(id) === String(caID);
            });
            const folderName = folder ? (folder.catalogName || folder.caName || String(caID)) : String(caID);

            let realFolderId;
            if (isStagingTarget) {
                realFolderId = realRootFolderId;
            } else {
                // 在 realRootFolderId 下查找或创建子目录（与 cloud189 逻辑一致）
                const matchedSubId = await this._findMatchingFolder139(cloud139, realRootFolderId, folderName);
                if (matchedSubId) {
                    realFolderId = matchedSubId;
                    logTaskEvent(`[139] 使用已有子目录: "${folderName}" (${matchedSubId})`);
                } else {
                    logTaskEvent(`[139] 创建子目录: "${folderName}" 在 (${realRootFolderId})`);
                    const createdSub = await cloud139.createFolderHcy(realRootFolderId, folderName);
                    if (!createdSub?.fileId) throw new Error(`创建子目录 "${folderName}" 失败`);
                    realFolderId = createdSub.fileId;
                    logTaskEvent(`[139] 已创建子目录: "${folderName}" (${realFolderId})`);
                }
            }

            const task = this.taskRepo.create({
                accountId: taskDto.accountId,
                shareLink: taskDto.shareLink,
                shareId: linkID,
                shareFolderId: String(caID),
                shareFolderName: folderName,
                shareMode: 0,
                targetFolderId: effectiveTargetFolderId,
                realFolderId: realFolderId,
                realFolderName: isStagingTarget ? rootRealFolderName : this._joinFolderPath(rootRealFolderName, folderName),
                realRootFolderId: realRootFolderId,
                parentFileId: effectiveTargetFolderId,
                resourceName: taskName,
                status: 'pending',
                totalEpisodes: taskDto.totalEpisodes,
                currentEpisodes: 0,
                accessCode: effectivePasswd,
                matchPattern: taskDto.matchPattern,
                matchOperator: taskDto.matchOperator,
                matchValue: taskDto.matchValue,
                remark: taskDto.remark,
                enableCron: taskDto.enableCron,
                cronExpression: taskDto.cronExpression,
                sourceRegex: taskDto.sourceRegex,
                targetRegex: taskDto.targetRegex,
                movieRenameFormat: taskDto.movieRenameFormat || '',
                tvRenameFormat: taskDto.tvRenameFormat || '',
                isFolder: true,
                tmdbId: taskDto.tmdbId ? String(taskDto.tmdbId) : null,
                videoType: taskDto.videoType || 'tv',
                enableTaskScraper: Boolean(taskDto.enableTaskScraper),
                tmdbContent: tmdbContent,
            });
            tasks.push(await this.taskRepo.save(task));
        }

        if (tasks.length === 0) {
            throw new Error('未选择任何目录，请至少选择一个目录');
        }

        if (taskDto.enableCron) {
            for (const task of tasks) {
                SchedulerService.saveTaskJob(task, this);
            }
        }
        return tasks;
    }

    // 根据分享链接获取文件目录组合
    async parseShareFolderByShareLink(shareLink, accountId, accessCode) {
        const account = await this._getAccountById(accountId)
        if (!account) {
            throw new Error('账号不存在')
        }
        const cloud139 = Cloud139Service.getInstance(account);
        return this.taskParserService.buildCloud139ShareFolders(cloud139, shareLink, accessCode);
    }

    // 根据id获取任务
    async getTaskById(id) {
        return await this.taskRepo.findOne({
            where: { id: parseInt(id) },
            relations: {
                account: true
            },
            select: {
                account: {
                    username: true,
                    localStrmPrefix: true,
                    cloudStrmPrefix: true,
                    alistStrmPath: true,
                    alistNativePath: true,
                    embyLibraryPath: true,
                    embyPathReplace: true
                }
            }
        });
    }
    // 根据布隆过滤器判断是否被和谐
    isHarmonized(file) {
        // 检查资源是否被和谐
        if (harmonizedFilter.isHarmonized(file.md5)) {
            logTaskEvent(`文件 ${file.name} 被和谐`);
            return true;
        }    
        return false
    }

    // 根据文件id批量删除文件
    async deleteFiles(taskId, files) {
        return this.taskStorageService.deleteFiles(taskId, files);
    }

    // 删除移动云盘（cloud139）文件/目录
    async deleteCloudFile139(cloud139, file) {
        return this.taskStorageService.deleteCloudFile139(cloud139, file);
    }

    /**
     * 判断任务是否正在执行。
     * @param {number|string} taskId
     * @returns {boolean}
     */
    isTaskRunning(taskId) {
        return this.runningTaskIds.has(taskId);
    }

    /**
     * 标记任务进入执行态，防止同任务并发写入。
     * @param {number|string} taskId
     */
    markTaskRunning(taskId) {
        this.runningTaskIds.add(taskId);
    }

    /**
     * 清理任务执行态标记。
     * @param {number|string} taskId
     */
    markTaskFinished(taskId) {
        this.runningTaskIds.delete(taskId);
    }
}

module.exports = { TaskService };
