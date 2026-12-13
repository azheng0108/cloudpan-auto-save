// 缓存管理类（向后兼容：未显式传入 ttlSeconds 时保持永不过期的历史行为）
class CacheManager {
    constructor(ttl = 600, options = {}) {
        this.cache = new Map();
        this.ttl = ttl * 1000; // 转换为毫秒
        this.maxSize = Number(options.maxSize) > 0 ? Number(options.maxSize) : 0;
        this.inflight = new Map();
    }

    set(key, value, ttlSeconds) {
        if (this.cache.has(key)) {
            this.cache.delete(key);
        }
        const hasExplicitTtl = typeof ttlSeconds === 'number' && Number.isFinite(ttlSeconds) && ttlSeconds > 0;
        this.cache.set(key, {
            value,
            timestamp: Date.now(),
            expiresAt: hasExplicitTtl ? Date.now() + ttlSeconds * 1000 : null,
        });
        if (this.maxSize > 0 && this.cache.size > this.maxSize) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) {
                this.cache.delete(oldestKey);
            }
        }
    }

    get(key) {
        const data = this.cache.get(key);
        if (!data) return undefined;

        if (data.expiresAt && Date.now() > data.expiresAt) {
            this.cache.delete(key);
            return undefined;
        }

        return data.value;
    }

    has(key) {
        return this.get(key) !== undefined;
    }

    /**
     * 缓存优先 + 并发请求去重（同一 key 并发请求只触发一次 loader）
     */
    async wrap(key, ttlSeconds, loader) {
        const hit = this.get(key);
        if (hit !== undefined) return hit;
        if (this.inflight.has(key)) {
            return this.inflight.get(key);
        }
        const promise = (async () => {
            try {
                const value = await loader();
                if (value !== undefined) {
                    this.set(key, value, ttlSeconds);
                }
                return value;
            } finally {
                this.inflight.delete(key);
            }
        })();
        this.inflight.set(key, promise);
        return promise;
    }

    cleanup() {
        const now = Date.now();
        for (const [key, data] of this.cache.entries()) {
            const expired = data.expiresAt ? now > data.expiresAt : (now - data.timestamp > this.ttl);
            if (expired) {
                this.cache.delete(key);
            }
        }
    }

    clear() {
        this.cache.clear();
        this.inflight.clear();
    }

    clearPrefix(prefix) {
        for (const key of this.cache.keys()) {
            if (String(key).startsWith(prefix)) {
                this.cache.delete(key);
            }
        }
    }
}

module.exports = { CacheManager };
