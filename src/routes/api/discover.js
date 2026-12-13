'use strict';

const { MediaDiscoverService, DiscoverError } = require('../../services/MediaDiscoverService');
const logger = require('../../utils/logger');

function handleDiscoverError(res, err) {
    if (err instanceof DiscoverError) {
        return res.status(err.statusCode || 400).json({
            success: false,
            code: err.code,
            error: err.message,
        });
    }
    logger.error(`[DiscoverRoute] 未预期异常: ${err?.message}`, { stack: err?.stack });
    return res.status(500).json({
        success: false,
        code: 'INTERNAL_ERROR',
        error: err?.message || '服务器内部错误',
    });
}

function registerDiscoverRoutes(app, deps = {}) {
    const { taskRepo } = deps;
    const discoverService = new MediaDiscoverService({ taskRepo });

    app.get('/api/discover/feed', async (req, res) => {
        try {
            const data = await discoverService.getFeed(req.query || {});
            return res.json({ success: true, data });
        } catch (err) {
            return handleDiscoverError(res, err);
        }
    });

    app.get('/api/discover/detail/:type/:id', async (req, res) => {
        try {
            const data = await discoverService.getDetail(req.params.type, req.params.id, req.query || {});
            return res.json({ success: true, data });
        } catch (err) {
            return handleDiscoverError(res, err);
        }
    });

    app.get('/api/discover/calendar', async (req, res) => {
        try {
            const data = await discoverService.getCalendar(req.query || {});
            return res.json({ success: true, data });
        } catch (err) {
            return handleDiscoverError(res, err);
        }
    });
}

module.exports = {
    registerDiscoverRoutes,
};
