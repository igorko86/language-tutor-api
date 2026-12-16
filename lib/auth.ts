import crypto from 'crypto';
import { pool } from './db.js';

export interface User {
  id: string | number;
  email: string;
  api_token: string;
}

export async function loginOrRegisterByEmail(email: string): Promise<User> {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail) {
    throw new Error('Email is required');
  }

  const existingResult = await pool.query<User>(
    'SELECT id, email, api_token FROM users WHERE LOWER(email) = LOWER($1)',
    [normalizedEmail]
  );

  const user = existingResult.rows[0];
  if (user) {
    return user;
  }

  const id = `usr_${crypto.randomUUID()}`;
  const apiToken = `tok_${crypto.randomBytes(24).toString('hex')}`;
  const insertResult = await pool.query<User>(
    'INSERT INTO users (id, email, api_token) VALUES ($1, $2, $3) RETURNING id, email, api_token',
    [id, normalizedEmail, apiToken]
  );

  const newUser = insertResult.rows[0];
  if (!newUser) {
    throw new Error('Failed to create user');
  }
  return newUser;
}

export async function requireUser(authHeader: string | undefined): Promise<User | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return null;
  }

  const result = await pool.query<User>(
    'SELECT id, email, api_token FROM users WHERE api_token = $1',
    [token]
  );

  const user = result.rows[0];
  return user ?? null;
}