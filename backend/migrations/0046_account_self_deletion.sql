-- 账号自主注销标记：区分管理员停用（deleted = true, self_deleted = false）与用户自主永久注销
-- （deleted = true, self_deleted = true）。自主注销会立即清除全部个人资料与凭据，且不可由管理员恢复。
ALTER TABLE public.users
    ADD COLUMN IF NOT EXISTS self_deleted BOOLEAN NOT NULL DEFAULT false;

-- 数据库级防线：混部或回滚期间旧实例若尝试把 self_deleted=true 的账号恢复为 deleted=false，
-- 由 PostgreSQL CHECK 约束直接拒绝。
ALTER TABLE public.users
    DROP CONSTRAINT IF EXISTS chk_users_self_deleted_implies_deleted;
ALTER TABLE public.users
    ADD CONSTRAINT chk_users_self_deleted_implies_deleted
    CHECK (NOT self_deleted OR deleted);

-- 可恢复的提交后媒体清理队列：账号注销事务内写入待清理目标（历史/当前头像前缀与孤立点位图片 URL），
-- 提交后由异步任务及后台巡检清理磁盘原图与 .renditions-v1 缩略图；瞬时 I/O 失败或进程重启后自动重试。
CREATE TABLE IF NOT EXISTS public.pending_media_deletions (
    id BIGSERIAL PRIMARY KEY,
    kind VARCHAR(32) NOT NULL CHECK (kind IN ('url', 'avatar_prefix')),
    target VARCHAR(512) NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_pending_media_deletions_next_attempt
    ON public.pending_media_deletions (next_attempt_at ASC, id ASC);
