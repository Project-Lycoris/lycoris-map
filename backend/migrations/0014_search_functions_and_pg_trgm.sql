-- 业务与 PostgreSQL 专项加固（阶段 1a：无表锁扩展与 IMMUTABLE 检索函数）。
--
-- 为避免迁移与在线业务（如上传完成、提案审核）发生跨表锁顺序死锁，
-- 每张存量表的短锁元数据 DDL 独立放在单独事务（0015..0020）中执行。

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 统一检索文本函数（IMMUTABLE + PARALLEL SAFE，供 0026/0027 部分 GIN 三元组索引与查询共享）。
CREATE OR REPLACE FUNCTION public.marker_search_text(
    p_title text,
    p_description text,
    p_category text,
    p_categories text[],
    p_opening_hours_note text
) RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT lower(
        coalesce(p_title, '') || ' '
        || coalesce(p_description, '') || ' '
        || coalesce(p_category, '') || ' '
        || coalesce(array_to_string(p_categories, ' '), '') || ' '
        || coalesce(p_opening_hours_note, '')
    )
$$;

CREATE OR REPLACE FUNCTION public.translation_search_text(
    p_title text,
    p_description text
) RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
    SELECT lower(coalesce(p_title, '') || ' ' || coalesce(p_description, ''))
$$;
