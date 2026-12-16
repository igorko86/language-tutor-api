-- Up Migration

-- Додаємо автоматично обчислювану (GENERATED) колонку search_tsv типу tsvector.
-- PostgreSQL сам приводить слова з content до початкової форми (running -> run, indexes -> index)
-- для англійської мови та оновлює її при кожному INSERT або UPDATE.
ALTER TABLE user_memories
    ADD COLUMN search_tsv tsvector
        GENERATED ALWAYS AS (to_tsvector('english', coalesce(content, ''))) STORED;

-- GIN-індекс робить повнотекстовий пошук миттєвим навіть на сотнях тисяч записів.
CREATE INDEX idx_user_memories_search_tsv
    ON user_memories USING GIN (search_tsv);

-- Down Migration
DROP INDEX IF EXISTS idx_user_memories_search_tsv;

ALTER TABLE user_memories
DROP COLUMN IF EXISTS search_tsv;
