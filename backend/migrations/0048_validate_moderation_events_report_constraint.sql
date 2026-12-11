-- no-transaction
-- 独立事务校验 moderation_events 扩展后的 target_kind 约束，仅持 SHARE UPDATE EXCLUSIVE 锁，不阻塞读写。
ALTER TABLE public.moderation_events
    VALIDATE CONSTRAINT ck_moderation_events_target_kind;
