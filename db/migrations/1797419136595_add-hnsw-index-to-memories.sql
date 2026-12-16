-- Up Migration

-- HNSW індекс для швидкого приблизного пошуку за косинусною відстанню (<=>).
-- vector_cosine_ops відповідає саме оператору <=> (для <-> був би vector_l2_ops).
-- m = 16 (кількість зв'язків на вузол), ef_construction = 64 (глибина побудови графа).
CREATE INDEX idx_user_memories_embedding_hnsw
    ON user_memories USING hnsw (embedding vector_cosine_ops)
    WITH (m = 16, ef_construction = 64);

-- Down Migration
DROP INDEX IF EXISTS idx_user_memories_embedding_hnsw;
