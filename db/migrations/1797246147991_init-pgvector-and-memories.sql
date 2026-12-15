-- Up Migration
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE users (
                       id TEXT PRIMARY KEY,
                       email TEXT NOT NULL UNIQUE,
                       api_token TEXT NOT NULL UNIQUE,
                       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE user_memories (
                               id BIGSERIAL PRIMARY KEY,
                               user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                               kind TEXT NOT NULL DEFAULT 'vocab',
                               content TEXT NOT NULL,
                               embedding vector(768) NOT NULL,
                               created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_user_memories_user_id ON user_memories (user_id);

-- Down Migration
DROP TABLE IF EXISTS user_memories;
DROP TABLE IF EXISTS users;
