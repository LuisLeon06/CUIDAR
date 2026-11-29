import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number
) => Promise<Buffer>;

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface PublicUser {
  id: string;
  name: string;
  email: string;
  cityName: string;
  registeredAt: string;
}

export interface UserState {
  inventory: unknown[];
  impact: unknown | null;
  totalScansCount: number;
}

interface UserRow {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  city_name: string;
  registered_at: string;
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scryptAsync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(expected, actual);
}

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

const toPublicUser = (row: UserRow): PublicUser => ({
  id: row.id,
  name: row.name,
  email: row.email,
  cityName: row.city_name,
  registeredAt: row.registered_at,
});

export class CuidarStore {
  private db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        city_name TEXT NOT NULL,
        registered_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_state (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        inventory_json TEXT NOT NULL,
        impact_json TEXT,
        total_scans INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  private findUserRow(email: string): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE email = ?').get(email) as
      | UserRow
      | undefined;
  }

  /** Returns null when the email is already registered. */
  async createUser(input: {
    name: string;
    email: string;
    password: string;
    cityName: string;
  }): Promise<PublicUser | null> {
    if (this.findUserRow(input.email)) return null;
    const row: UserRow = {
      id: randomUUID(),
      name: input.name,
      email: input.email,
      password_hash: await hashPassword(input.password),
      city_name: input.cityName,
      registered_at: new Date().toISOString(),
    };
    try {
      this.db
        .prepare(
          'INSERT INTO users (id, name, email, password_hash, city_name, registered_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(row.id, row.name, row.email, row.password_hash, row.city_name, row.registered_at);
    } catch {
      return null;
    }
    return toPublicUser(row);
  }

  async verifyCredentials(email: string, password: string): Promise<PublicUser | null> {
    const row = this.findUserRow(email);
    if (!row) {
      // Spend comparable time so response timing does not reveal which emails exist
      await hashPassword(password);
      return null;
    }
    return (await verifyPassword(password, row.password_hash)) ? toPublicUser(row) : null;
  }

  createSession(userId: string): string {
    const token = randomBytes(32).toString('hex');
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(hashToken(token), userId, Date.now() + SESSION_TTL_MS);
    return token;
  }

  getUserBySession(token: string): PublicUser | null {
    const row = this.db
      .prepare(
        `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`
      )
      .get(hashToken(token), Date.now()) as UserRow | undefined;
    return row ? toPublicUser(row) : null;
  }

  deleteSession(token: string) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
  }

  updateProfile(userId: string, changes: { name?: string; cityName?: string }): PublicUser | null {
    this.db
      .prepare(
        'UPDATE users SET name = COALESCE(?, name), city_name = COALESCE(?, city_name) WHERE id = ?'
      )
      .run(changes.name ?? null, changes.cityName ?? null, userId);
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as
      | UserRow
      | undefined;
    return row ? toPublicUser(row) : null;
  }

  deleteUser(userId: string) {
    this.db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  }

  /** Returns null when the user has never saved any state. */
  getState(userId: string): UserState | null {
    const row = this.db.prepare('SELECT * FROM user_state WHERE user_id = ?').get(userId) as
      | { inventory_json: string; impact_json: string | null; total_scans: number }
      | undefined;
    if (!row) return null;
    return {
      inventory: JSON.parse(row.inventory_json),
      impact: row.impact_json ? JSON.parse(row.impact_json) : null,
      totalScansCount: row.total_scans,
    };
  }

  saveState(userId: string, state: UserState) {
    this.db
      .prepare(
        `INSERT INTO user_state (user_id, inventory_json, impact_json, total_scans, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           inventory_json = excluded.inventory_json,
           impact_json = excluded.impact_json,
           total_scans = excluded.total_scans,
           updated_at = excluded.updated_at`
      )
      .run(
        userId,
        JSON.stringify(state.inventory),
        state.impact ? JSON.stringify(state.impact) : null,
        state.totalScansCount,
        new Date().toISOString()
      );
  }
}
