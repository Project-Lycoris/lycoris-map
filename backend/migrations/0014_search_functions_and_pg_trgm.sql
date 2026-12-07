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

-- 对任意有限 IEEE-754 float8 角度执行精确模 360 约简（跨 PG 17/18 无 numeric 15 位有效数字舍入误差）：
-- 大于等于 2^63 时按 Sterbenz 引理精确减 360 * 2^k（360 仅占 6 位尾数，单步减法零舍入误差），
-- 落入 bigint 范围后以 `trunc(v)::bigint % 360 + (v - trunc(v))` 精确收尾；非有限值返回 NULL。
CREATE OR REPLACE FUNCTION public.reduce_degrees_360(p_deg double precision)
RETURNS double precision
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
    v double precision;
    k integer;
    step double precision;
    rem double precision;
BEGIN
    IF p_deg IS NULL OR NOT (p_deg > '-Infinity'::double precision AND p_deg < 'Infinity'::double precision) THEN
        RETURN NULL;
    END IF;
    v := abs(p_deg);
    WHILE v >= 9223372036854774784.0::double precision LOOP
        k := LEAST(1015, GREATEST(0, floor(ln(v / 360.0::double precision) / ln(2.0::double precision))::integer));
        step := 360.0::double precision * power(2.0::double precision, k);
        WHILE step > v LOOP
            step := step * 0.5::double precision;
        END LOOP;
        WHILE step <= v * 0.5::double precision LOOP
            step := step * 2.0::double precision;
        END LOOP;
        v := v - step;
    END LOOP;
    rem := (trunc(v)::bigint % 360)::double precision + (v - trunc(v));
    IF p_deg < 0.0::double precision THEN
        rem := -rem;
    END IF;
    RETURN rem;
END;
$$;
