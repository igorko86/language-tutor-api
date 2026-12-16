-- Up Migration

-- Очищаємо старі тестові рядки перед додаванням обов'язкового dedup_key
TRUNCATE TABLE user_memories;

DROP INDEX IF EXISTS idx_user_memories_dedup;

-- dedup_key зберігає канонічний ключ запису (наприклад, 'vocab:delayed' або 'mistake:go-went'),
-- щоб однакове слово в різних прикладах речень оновлювало існуючий запис, а не плодило дублі.
ALTER TABLE user_memories
    ADD COLUMN dedup_key TEXT NOT NULL;

CREATE UNIQUE INDEX idx_user_memories_user_dedup
    ON user_memories (user_id, dedup_key);

-- Down Migration
DROP INDEX IF EXISTS idx_user_memories_user_dedup;

ALTER TABLE user_memories
DROP COLUMN IF EXISTS dedup_key;

CREATE UNIQUE INDEX idx_user_memories_dedup
    ON user_memories (user_id, kind, content);
