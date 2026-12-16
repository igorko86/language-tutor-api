-- Up Migration

-- 1. Додаємо колонку metadata (JSONB) для гнучких атрибутів (джерело статті, рівень тощо),
-- залишаючи user_id окремою колонкою заради швидкості індексів і FOREIGN KEY.
ALTER TABLE user_memories
    ADD COLUMN metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN hit_count INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 2. Унікальний індекс для дедуплікації:
-- Один і той самий користувач (user_id) + тип запису (kind) + точний текст (content)
-- не можуть дублюватися. Замість створення копії ми оновлюватимемо hit_count і updated_at.
CREATE UNIQUE INDEX idx_user_memories_dedup
    ON user_memories (user_id, kind, content);

-- Down Migration
DROP INDEX IF EXISTS idx_user_memories_dedup;

ALTER TABLE user_memories
DROP COLUMN IF EXISTS updated_at,
  DROP COLUMN IF EXISTS hit_count,
  DROP COLUMN IF EXISTS metadata;
