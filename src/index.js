require('dotenv').config();
require('express-async-errors');
const fs = require('fs');
const express = require('express');
const { AppDataSource } = require('./database');
const { Account, Task, CommonFolder, TransferredFile, TaskError } = require('./entities');
const { TaskService } = require('./services/task');
const { MessageUtil } = require('./services/message');
const { CacheManager } = require('./services/CacheManager')
const ConfigService = require('./services/ConfigService');
const packageJson = require('../package.json');
const session = require('express-session');
const FileStore = require('session-file-store')(session);
const { SchedulerService } = require('./services/scheduler');
const { initSSE, cleanupSSEConnections } = require('./utils/logUtils');
const TelegramBotManager = require('./utils/TelegramBotManager');
const { registerRoutes } = require('./routes');
const path = require('path');
const cors = require('cors');
const logger = require('./utils/logger');

const app = express();
const sessionsPath = path.resolve(process.cwd(), 'data', 'sessions');

const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean)
    : [];

const corsOptionsDelegate = (req, callback) => {
    const origin = req.headers.origin;
    if (!origin) {
        return callback(null, { origin: true, credentials: true });
    }

    const requestHostRaw = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
    const allowedSet = new Set(allowedOrigins.map(item => item.toLowerCase()));
    const allowAll = allowedSet.has('*');

    let originHost = '';
    let originHostname = '';
    try {
        const parsed = new URL(origin);
        originHost = parsed.host.toLowerCase();
        originHostname = parsed.hostname.toLowerCase();
    } catch (_) {
        const error = new Error('CORS来源格式无效');
        error.status = 403;
        error.statusCode = 403;
        return callback(error);
    }

    const requestHostname = requestHostRaw.split(':')[0];
    const isSameHost = requestHostRaw && originHost === requestHostRaw;
    const isInAllowList = allowedSet.has(origin.toLowerCase()) || allowedSet.has(originHost);
    const isLocalhost = originHostname === 'localhost' || originHostname === '127.0.0.1' || originHostname === '::1';
    const isSameHostname = requestHostname && originHostname === requestHostname;
    const isDev = process.env.NODE_ENV !== 'production';

    if (allowAll || isSameHost || isInAllowList || isLocalhost || isSameHostname || isDev) {
        return callback(null, {
            origin: true,
            methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
            allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'x-api-key'],
            credentials: true,
        });
    }

    const error = new Error('CORS策略禁止此来源');
    error.status = 403;
    error.statusCode = 403;
    return callback(error);
};

app.use(cors(corsOptionsDelegate));
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));

const sessionSecret = ConfigService.getOrCreateSessionSecret();
app.use(session({
    store: new FileStore({
        path: sessionsPath,       // session文件存储路径（绝对路径，避免工作目录波动）
        ttl: 30 * 24 * 60 * 60,  // session过期时间，单位秒
        reapInterval: 3600,       // 清理过期session间隔，单位秒
        retries: 5,
        factor: 1,
        minTimeout: 50,
        maxTimeout: 200,
        logFn: () => {},       // 保持静默，避免刷屏
        reapAsync: false,      // Windows 下减少并发文件操作
        reapSyncFallback: true,
    }),
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
        maxAge: 24 * 60 * 60 * 1000 * 30, // 30天
    },
}));

let server = null;
let isShuttingDown = false;

const gracefulShutdown = async (signal, botManager) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info(`收到退出信号 ${signal}，开始优雅停机...`);

    try {
        if (server) {
            await new Promise((resolve) => {
                server.close(() => {
                    logger.info('HTTP服务器已关闭');
                    resolve();
                });
                setTimeout(resolve, 10000);
            });
        }

        cleanupSSEConnections();
        SchedulerService.stopAllJobs();

        if (botManager) {
            await botManager.handleBotStatus('', '', false);
        }

        if (AppDataSource.isInitialized) {
            await AppDataSource.destroy();
            logger.info('数据库连接已关闭');
        }

        process.exit(0);
    } catch (error) {
        logger.error('优雅停机失败', { error: error.message, stack: error.stack });
        process.exit(1);
    }
};

// 初始化数据库连接
AppDataSource.initialize().then(async () => {
    // 当前版本优先使用发布时注入的 APP_VERSION，回退到 package.json
    const currentVersion = String(process.env.APP_VERSION || packageJson.version || 'dev').replace(/^v/i, '');
    const assetVersion = process.env.NODE_ENV === 'production'
        ? currentVersion
        : `${currentVersion}-${Date.now()}`;
    logger.info(`当前系统版本: ${currentVersion}`);
    logger.info('数据库连接成功');

    try {
        const { OrganizeProtectionService } = require('./services/OrganizeProtectionService');
        await OrganizeProtectionService.initFromDatabase(AppDataSource);
    } catch (_) {}

    const accountRepo = AppDataSource.getRepository(Account);
    const taskRepo = AppDataSource.getRepository(Task);
    const commonFolderRepo = AppDataSource.getRepository(CommonFolder);
    const transferredFileRepo = AppDataSource.getRepository(TransferredFile);
    const taskErrorRepo = AppDataSource.getRepository(TaskError);
    const taskService = new TaskService(taskRepo, accountRepo, transferredFileRepo, taskErrorRepo);
    const messageUtil = new MessageUtil();
    // 机器人管理
    const botManager = TelegramBotManager.getInstance();
    // 初始化机器人
    await botManager.handleBotStatus(
        ConfigService.getConfigValue('telegram.bot.botToken'),
        ConfigService.getConfigValue('telegram.bot.chatId'),
        ConfigService.getConfigValue('telegram.bot.enable')
    );
    // 初始化缓存管理器（限制最大条目并定期清理过期缓存，防止内存无限增长）
    const folderCache = new CacheManager(600, { maxSize: 500 });
    const folderCacheCleanupTimer = setInterval(() => folderCache.cleanup(), 10 * 60 * 1000);
    if (typeof folderCacheCleanupTimer.unref === 'function') {
        folderCacheCleanupTimer.unref();
    }
    // 初始化任务定时器
    await SchedulerService.initTaskJobs(taskRepo, taskService);

    registerRoutes(app, {
        publicDir: (() => {
        const frontendDist = path.resolve(process.cwd(), 'frontend', 'dist');
        const distPublic = path.resolve(process.cwd(), 'dist', 'public');
        return fs.existsSync(frontendDist)
            ? frontendDist
            : (fs.existsSync(distPublic) ? distPublic : path.join(__dirname, 'public'));
    })(),
        currentVersion,
        assetVersion,
        accountRepo,
        taskRepo,
        commonFolderRepo,
        transferredFileRepo,
        taskErrorRepo,
        taskService,
        messageUtil,
        botManager,
        folderCache,
    });
    initSSE(app)

    // 全局错误处理中间件（必须在路由之后）
    app.use((err, req, res, next) => {
        if (res.headersSent) {
            logger.warn('错误发生时响应已发送，跳过重复写入响应头', {
                error: err.message,
                url: req.url,
                method: req.method,
            });
            return next(err);
        }

        if (err.status === 403 || err.statusCode === 403) {
            logger.warn(`访问被拒绝: ${err.message}`, {
                url: req.url,
                method: req.method,
            });
        } else {
            logger.error('捕获到全局异常', {
                error: err.message,
                stack: err.stack,
                url: req.url,
                method: req.method,
            });
        }
        res.status(err.status || 500).json({
            success: false,
            error: process.env.NODE_ENV === 'production' ? '服务器内部错误' : err.message,
        });
    });

    // 启动服务器
    const port = process.env.PORT || 3000;
    server = app.listen(port, () => {
        logger.info(`服务器运行在 http://localhost:${port}`);
    });

    process.on('SIGTERM', () => gracefulShutdown('SIGTERM', botManager));
    process.on('SIGINT', () => gracefulShutdown('SIGINT', botManager));
}).catch(error => {
    logger.error('数据库连接失败', { error: error.message, stack: error.stack });
});
