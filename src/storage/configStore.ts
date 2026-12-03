import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import {
  decryptSecret,
  encryptSecret,
  generateClientId,
  generateEditToken,
  getSecretStatus,
  hashEditToken,
  verifyEditToken,
} from '../security/crypto';

export type ProxyMode = 'none' | 'easyproxy' | 'mediaflow';

export interface ClientConfigInput {
  selectedChannels: string[];
  selectedCategories?: string[];
  homeCatalogs?: boolean;
  proxyMode?: ProxyMode;
  proxyUrl?: string;
  proxyPassword?: string;
  keepExistingProxyPassword?: boolean;
  showClean?: boolean;
}

export interface SafeClientConfig {
  clientId: string;
  selectedChannels: string[];
  selectedCategories: string[];
  homeCatalogs: boolean;
  proxyMode: ProxyMode;
  proxyUrl: string;
  hasProxyPassword: boolean;
  showClean: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeClientConfig {
  clientId: string;
  selectedChannels: string[];
  selectedCategories: string[];
  homeCatalogs: boolean;
  proxyMode: ProxyMode;
  proxyUrl: string | null;
  proxyPassword: string | null;
  showClean: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoredClientRow {
  clientId: string;
  editTokenHash: string;
  selectedChannels: string[];
  selectedCategories: string[];
  homeCatalogs: boolean;
  proxyMode: ProxyMode;
  proxyUrlEnc: string | null;
  proxyPasswordEnc: string | null;
  showClean: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StorageStatusInfo {
  mode: 'postgres' | 'local-ephemeral';
  persistent: boolean;
  warning?: string;
  encryptionWarning?: string;
}

export interface ConfigStore {
  init(): Promise<void>;
  getStorageInfo(): StorageStatusInfo;
  createClient(input: ClientConfigInput): Promise<{ clientId: string; editToken: string; config: SafeClientConfig }>;
  getClientAuthorized(clientId: string, editToken: string): Promise<SafeClientConfig | null>;
  getClientForRuntime(clientId: string): Promise<RuntimeClientConfig | null>;
  updateClient(clientId: string, editToken: string, input: ClientConfigInput): Promise<SafeClientConfig | null>;
  deleteClient(clientId: string, editToken: string): Promise<boolean>;
  close(): Promise<void>;
}

function sanitizeBaseUrl(raw?: string | null): string {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function normalizeProxyMode(mode?: string): ProxyMode {
  if (mode === 'easyproxy' || mode === 'mediaflow') return mode;
  return 'none';
}

function normalizeStringArray(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function safeDecryptOptional(enc: string | null): string | null {
  if (!enc) return null;
  try {
    return decryptSecret(enc) || null;
  } catch (err: any) {
    console.warn('[SONIX][STORAGE] Failed to decrypt stored field (check CONFIG_SECRET):', err?.message || err);
    return null;
  }
}

function toSafeConfig(row: StoredClientRow): SafeClientConfig {
  const decryptedUrl = safeDecryptOptional(row.proxyUrlEnc);
  return {
    clientId: row.clientId,
    selectedChannels: row.selectedChannels,
    selectedCategories: row.selectedCategories,
    homeCatalogs: row.homeCatalogs,
    proxyMode: row.proxyMode,
    proxyUrl: decryptedUrl || '',
    hasProxyPassword: Boolean(row.proxyPasswordEnc),
    showClean: row.showClean,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toRuntimeConfig(row: StoredClientRow): RuntimeClientConfig {
  return {
    clientId: row.clientId,
    selectedChannels: row.selectedChannels,
    selectedCategories: row.selectedCategories,
    homeCatalogs: row.homeCatalogs,
    proxyMode: row.proxyMode,
    proxyUrl: safeDecryptOptional(row.proxyUrlEnc),
    proxyPassword: safeDecryptOptional(row.proxyPasswordEnc),
    showClean: row.showClean,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function buildEncryptedProxyFields(
  input: ClientConfigInput,
  existingRow?: StoredClientRow
): { proxyMode: ProxyMode; proxyUrlEnc: string | null; proxyPasswordEnc: string | null } {
  let proxyMode = normalizeProxyMode(input.proxyMode);
  const cleanUrl = sanitizeBaseUrl(input.proxyUrl);
  const rawPass = typeof input.proxyPassword === 'string' ? input.proxyPassword : '';

  if (!cleanUrl && proxyMode !== 'none') {
    // Allow explicit clean mode if no proxy URL is configured
    proxyMode = 'none';
  }
  if (cleanUrl && proxyMode === 'none') {
    proxyMode = 'easyproxy';
  }
  if (proxyMode === 'none' || !cleanUrl) {
    return { proxyMode: 'none', proxyUrlEnc: null, proxyPasswordEnc: null };
  }

  const proxyUrlEnc = encryptSecret(cleanUrl);
  let proxyPasswordEnc: string | null = null;
  if (rawPass.trim()) {
    proxyPasswordEnc = encryptSecret(rawPass.trim());
  } else if (input.keepExistingProxyPassword && existingRow?.proxyPasswordEnc) {
    proxyPasswordEnc = existingRow.proxyPasswordEnc;
  }

  return { proxyMode, proxyUrlEnc, proxyPasswordEnc };
}

export class PostgresConfigStore implements ConfigStore {
  private pool: Pool;
  private initialized = false;

  constructor(connectionString: string) {
    const useSsl = !/localhost|127\.0\.0\.1/i.test(connectionString) && !/sslmode=disable/i.test(connectionString);
    this.pool = new Pool({
      connectionString,
      ssl: useSsl ? { rejectUnauthorized: false } : undefined,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 8000,
    });
    this.pool.on('error', (err: Error) => {
      console.error('[SONIX][PG] Pool error:', err?.message || err);
    });
  }

  public getStorageInfo(): StorageStatusInfo {
    const sec = getSecretStatus();
    return {
      mode: 'postgres',
      persistent: true,
      encryptionWarning: sec.warning,
    };
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    const schemaSqlCandidates = [
      path.resolve(__dirname, '../db/schema.sql'),
      path.resolve(__dirname, '../../db/schema.sql'),
      path.resolve(process.cwd(), 'db/schema.sql'),
      path.resolve(process.cwd(), 'dist/db/schema.sql'),
    ];
    let sql = `
      CREATE TABLE IF NOT EXISTS sonix_clients (
        client_id TEXT PRIMARY KEY,
        edit_token_hash TEXT NOT NULL,
        selected_channels JSONB NOT NULL DEFAULT '[]'::jsonb,
        selected_categories JSONB NOT NULL DEFAULT '[]'::jsonb,
        home_catalogs BOOLEAN NOT NULL DEFAULT FALSE,
        proxy_mode TEXT NOT NULL DEFAULT 'none',
        proxy_url_enc TEXT,
        proxy_password_enc TEXT,
        show_clean BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_sonix_clients_updated_at ON sonix_clients (updated_at DESC);
    `;
    for (const candidate of schemaSqlCandidates) {
      try {
        if (fs.existsSync(candidate)) {
          sql = fs.readFileSync(candidate, 'utf8');
          break;
        }
      } catch {
        // fallback inline DDL
      }
    }
    await this.pool.query(sql);
    this.initialized = true;
    console.log('[SONIX][STORAGE] PostgreSQL persistent ConfigStore initialized.');
  }

  private mapDbRow(r: any): StoredClientRow {
    return {
      clientId: String(r.client_id),
      editTokenHash: String(r.edit_token_hash),
      selectedChannels: Array.isArray(r.selected_channels) ? r.selected_channels : [],
      selectedCategories: Array.isArray(r.selected_categories) ? r.selected_categories : [],
      homeCatalogs: Boolean(r.home_catalogs),
      proxyMode: normalizeProxyMode(r.proxy_mode),
      proxyUrlEnc: r.proxy_url_enc ? String(r.proxy_url_enc) : null,
      proxyPasswordEnc: r.proxy_password_enc ? String(r.proxy_password_enc) : null,
      showClean: Boolean(r.show_clean),
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : new Date().toISOString(),
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : new Date().toISOString(),
    };
  }

  private async fetchRawRow(clientId: string): Promise<StoredClientRow | null> {
    await this.init();
    const res = await this.pool.query('SELECT * FROM sonix_clients WHERE client_id = $1 LIMIT 1', [clientId]);
    if (!res.rows.length) return null;
    return this.mapDbRow(res.rows[0]);
  }

  public async createClient(input: ClientConfigInput): Promise<{ clientId: string; editToken: string; config: SafeClientConfig }> {
    await this.init();
    const clientId = generateClientId();
    const editToken = generateEditToken();
    const editTokenHash = hashEditToken(editToken);
    const selectedChannels = normalizeStringArray(input.selectedChannels);
    const selectedCategories = normalizeStringArray(input.selectedCategories);
    const homeCatalogs = Boolean(input.homeCatalogs);
    const showClean = Boolean(input.showClean);
    const proxyFields = buildEncryptedProxyFields(input);

    const res = await this.pool.query(
      `INSERT INTO sonix_clients (
         client_id, edit_token_hash, selected_channels, selected_categories,
         home_catalogs, proxy_mode, proxy_url_enc, proxy_password_enc, show_clean
       ) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        clientId,
        editTokenHash,
        JSON.stringify(selectedChannels),
        JSON.stringify(selectedCategories),
        homeCatalogs,
        proxyFields.proxyMode,
        proxyFields.proxyUrlEnc,
        proxyFields.proxyPasswordEnc,
        showClean,
      ]
    );
    const row = this.mapDbRow(res.rows[0]);
    return { clientId, editToken, config: toSafeConfig(row) };
  }

  public async getClientAuthorized(clientId: string, editToken: string): Promise<SafeClientConfig | null> {
    const row = await this.fetchRawRow(clientId);
    if (!row) return null;
    if (!verifyEditToken(editToken, row.editTokenHash)) {
      throw new UnauthorizedClientError('Invalid client edit token');
    }
    return toSafeConfig(row);
  }

  public async getClientForRuntime(clientId: string): Promise<RuntimeClientConfig | null> {
    const row = await this.fetchRawRow(clientId);
    if (!row) return null;
    return toRuntimeConfig(row);
  }

  public async updateClient(clientId: string, editToken: string, input: ClientConfigInput): Promise<SafeClientConfig | null> {
    const existing = await this.fetchRawRow(clientId);
    if (!existing) return null;
    if (!verifyEditToken(editToken, existing.editTokenHash)) {
      throw new UnauthorizedClientError('Invalid client edit token');
    }
    const selectedChannels = normalizeStringArray(input.selectedChannels);
    const selectedCategories = normalizeStringArray(input.selectedCategories);
    const homeCatalogs = Boolean(input.homeCatalogs);
    const showClean = Boolean(input.showClean);
    const proxyFields = buildEncryptedProxyFields(input, existing);

    const res = await this.pool.query(
      `UPDATE sonix_clients
       SET selected_channels = $2::jsonb,
           selected_categories = $3::jsonb,
           home_catalogs = $4,
           proxy_mode = $5,
           proxy_url_enc = $6,
           proxy_password_enc = $7,
           show_clean = $8,
           updated_at = NOW()
       WHERE client_id = $1
       RETURNING *`,
      [
        clientId,
        JSON.stringify(selectedChannels),
        JSON.stringify(selectedCategories),
        homeCatalogs,
        proxyFields.proxyMode,
        proxyFields.proxyUrlEnc,
        proxyFields.proxyPasswordEnc,
        showClean,
      ]
    );
    return toSafeConfig(this.mapDbRow(res.rows[0]));
  }

  public async deleteClient(clientId: string, editToken: string): Promise<boolean> {
    const existing = await this.fetchRawRow(clientId);
    if (!existing) return false;
    if (!verifyEditToken(editToken, existing.editTokenHash)) {
      throw new UnauthorizedClientError('Invalid client edit token');
    }
    const res = await this.pool.query('DELETE FROM sonix_clients WHERE client_id = $1', [clientId]);
    return (res.rowCount || 0) > 0;
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}

export class LocalEncryptedConfigStore implements ConfigStore {
  private filePath: string;
  private cache: Record<string, StoredClientRow> = {};
  private initialized = false;

  constructor(filePath?: string) {
    const target = filePath || process.env.SONIX_LOCAL_STORE_FILE || path.resolve(process.cwd(), 'data/sonix-clients.json');
    this.filePath = path.resolve(target);
  }

  public getStorageInfo(): StorageStatusInfo {
    const sec = getSecretStatus();
    return {
      mode: 'local-ephemeral',
      persistent: false,
      warning: 'DATABASE_URL is not configured. Using local file fallback (non-persistent across container restarts/redeploys). Set DATABASE_URL to PostgreSQL for production persistence.',
      encryptionWarning: sec.warning,
    };
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(this.filePath)) {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (raw.trim()) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          this.cache = parsed as Record<string, StoredClientRow>;
        }
      }
    }
    this.initialized = true;
    console.warn(`[SONIX][STORAGE] WARNING: DATABASE_URL is unset. Using local dev fallback at ${this.filePath} (NOT persistent in ephemeral container deployments).`);
  }

  private persist(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.cache, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  public async createClient(input: ClientConfigInput): Promise<{ clientId: string; editToken: string; config: SafeClientConfig }> {
    await this.init();
    const clientId = generateClientId();
    const editToken = generateEditToken();
    const now = new Date().toISOString();
    const proxyFields = buildEncryptedProxyFields(input);
    const row: StoredClientRow = {
      clientId,
      editTokenHash: hashEditToken(editToken),
      selectedChannels: normalizeStringArray(input.selectedChannels),
      selectedCategories: normalizeStringArray(input.selectedCategories),
      homeCatalogs: Boolean(input.homeCatalogs),
      proxyMode: proxyFields.proxyMode,
      proxyUrlEnc: proxyFields.proxyUrlEnc,
      proxyPasswordEnc: proxyFields.proxyPasswordEnc,
      showClean: Boolean(input.showClean),
      createdAt: now,
      updatedAt: now,
    };
    this.cache[clientId] = row;
    this.persist();
    return { clientId, editToken, config: toSafeConfig(row) };
  }

  public async getClientAuthorized(clientId: string, editToken: string): Promise<SafeClientConfig | null> {
    await this.init();
    const row = this.cache[clientId];
    if (!row) return null;
    if (!verifyEditToken(editToken, row.editTokenHash)) {
      throw new UnauthorizedClientError('Invalid client edit token');
    }
    return toSafeConfig(row);
  }

  public async getClientForRuntime(clientId: string): Promise<RuntimeClientConfig | null> {
    await this.init();
    const row = this.cache[clientId];
    if (!row) return null;
    return toRuntimeConfig(row);
  }

  public async updateClient(clientId: string, editToken: string, input: ClientConfigInput): Promise<SafeClientConfig | null> {
    await this.init();
    const existing = this.cache[clientId];
    if (!existing) return null;
    if (!verifyEditToken(editToken, existing.editTokenHash)) {
      throw new UnauthorizedClientError('Invalid client edit token');
    }
    const proxyFields = buildEncryptedProxyFields(input, existing);
    const updated: StoredClientRow = {
      ...existing,
      selectedChannels: normalizeStringArray(input.selectedChannels),
      selectedCategories: normalizeStringArray(input.selectedCategories),
      homeCatalogs: Boolean(input.homeCatalogs),
      proxyMode: proxyFields.proxyMode,
      proxyUrlEnc: proxyFields.proxyUrlEnc,
      proxyPasswordEnc: proxyFields.proxyPasswordEnc,
      showClean: Boolean(input.showClean),
      updatedAt: new Date().toISOString(),
    };
    this.cache[clientId] = updated;
    this.persist();
    return toSafeConfig(updated);
  }

  public async deleteClient(clientId: string, editToken: string): Promise<boolean> {
    await this.init();
    const existing = this.cache[clientId];
    if (!existing) return false;
    if (!verifyEditToken(editToken, existing.editTokenHash)) {
      throw new UnauthorizedClientError('Invalid client edit token');
    }
    delete this.cache[clientId];
    this.persist();
    return true;
  }

  public async close(): Promise<void> {
    // no-op
  }
}

export class UnauthorizedClientError extends Error {
  constructor(message = 'Unauthorized') {
    super(message);
    this.name = 'UnauthorizedClientError';
  }
}

let singletonStore: ConfigStore | null = null;
export function getConfigStore(): ConfigStore {
  if (!singletonStore) {
    const dbUrl = (process.env.DATABASE_URL || '').trim();
    if (dbUrl) {
      singletonStore = new PostgresConfigStore(dbUrl);
    } else {
      singletonStore = new LocalEncryptedConfigStore();
    }
  }
  return singletonStore;
}

export function __resetConfigStoreForTest(customStore?: ConfigStore | null): void {
  singletonStore = customStore || null;
}
