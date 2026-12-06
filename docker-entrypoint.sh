#!/bin/sh
set -e

# 获取用户指定的 PUID/PGID，未指定则默认使用 node 用户 (1000:1000)
PUID=${PUID:-1000}
PGID=${PGID:-1000}
ALLOW_ROOT_FALLBACK=${ALLOW_ROOT_FALLBACK:-true}

# 避免非 root 用户执行 npm 时写入 /root/.npm 触发 EACCES
export npm_config_cache=${npm_config_cache:-/tmp/.npm}

# 检查指定 UID/GID 对目录及其关键子项（logs / sqlite 数据库文件）是否均具备写权限
is_dir_writable_by_user() {
    target_dir="$1"
    if [ ! -d "$target_dir" ]; then
        return 0
    fi
    if ! su-exec "$PUID:$PGID" test -w "$target_dir" 2>/dev/null; then
        return 1
    fi
    if [ -d "$target_dir/logs" ] && ! su-exec "$PUID:$PGID" test -w "$target_dir/logs" 2>/dev/null; then
        return 1
    fi
    for db_file in "$target_dir"/*.sqlite "$target_dir"/*.sqlite-wal "$target_dir"/*.sqlite-shm "$target_dir"/*.db; do
        if [ -e "$db_file" ] && ! su-exec "$PUID:$PGID" test -w "$db_file" 2>/dev/null; then
            return 1
        fi
    done
    return 0
}

# 容器以非 root 用户直接启动（例如 docker run --user）时，不做 chown/su-exec
CURRENT_UID=$(id -u)
if [ "$CURRENT_UID" != "0" ]; then
    mkdir -p /home/data/logs /home/strm 2>/dev/null || true
    if [ ! -w "/home/data" ] || { [ -d "/home/data/logs" ] && [ ! -w "/home/data/logs" ]; }; then
        echo "[Entrypoint][ERROR] 当前容器以非 root (UID=$CURRENT_UID) 运行，且对 /home/data 或 /home/data/logs 无写入权限。" >&2
        echo "[Entrypoint][HINT] 请在宿主机执行: chown -R $CURRENT_UID:$(id -g) <你的data挂载目录> 或移除 --user 并使用 -e PUID=0 -e PGID=0 启动。" >&2
    fi
    exec "$@"
fi

# root 启动路径：先确保基础挂载子目录存在
mkdir -p /home/data/logs /home/strm 2>/dev/null || true

if [ "$PUID" != "0" ]; then
    # 修复 /home/data（含 logs 及既有 sqlite 数据库文件）所有权
    if [ -d "/home/data" ] && ! is_dir_writable_by_user "/home/data"; then
        echo "[Entrypoint] 检测到 /home/data（或其子目录/数据库文件）对 $PUID:$PGID 无写入权限，正在自动修正所有权..."
        chown -R "$PUID:$PGID" /home/data 2>/dev/null || true
    fi

    # 修复 /home/strm 所有权
    if [ -d "/home/strm" ] && ! su-exec "$PUID:$PGID" test -w "/home/strm" 2>/dev/null; then
        echo "[Entrypoint] 检测到 /home/strm 对 $PUID:$PGID 无写入权限，正在自动修正所有权..."
        chown -R "$PUID:$PGID" /home/strm 2>/dev/null || true
    fi

    # 复检：若宿主机挂载盘（如 NTFS/exFAT/SMB/Armbian 外接存储）不支持 chown 导致依然不可写
    if [ -d "/home/data" ] && ! is_dir_writable_by_user "/home/data"; then
        echo "[Entrypoint][WARN] 尝试 chown 后 $PUID:$PGID 仍无法写入 /home/data（常见于 Armbian/NAS 挂载的 NTFS/exFAT/SMB 分区或只读属主限制）。" >&2
        if [ "$ALLOW_ROOT_FALLBACK" = "true" ] && [ -w "/home/data" ]; then
            echo "[Entrypoint][WARN] 已自动降级为 root 运行以保障数据库与日志正常初始化（也可在启动参数显式配置 -e PUID=0 -e PGID=0）。" >&2
            exec "$@"
        fi
        echo "[Entrypoint][ERROR] 无法写入 /home/data，请为容器配置 -e PUID=0 -e PGID=0 或在宿主机修正目录权限（chown -R $PUID:$PGID /your/local/data）。" >&2
    fi

    export HOME=/tmp
    mkdir -p "$npm_config_cache" 2>/dev/null || true
    chown -R "$PUID:$PGID" "$npm_config_cache" 2>/dev/null || true

    # 通过 su-exec 降权运行后续命令（默认安全非 root）
    exec su-exec "$PUID:$PGID" "$@"
else
    # 用户明确指定 root 运行 (PUID=0)
    exec "$@"
fi
