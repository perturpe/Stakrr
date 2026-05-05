import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Pool } from "pg";
import type { AlertSettings } from "./tg-alerts.js";

export type ChatSubscription = {
  wallets: string[];
  walletTags: Record<string, string>;
  settings: AlertSettings;
};

export type SubscriptionStore = {
  chats: Record<string, ChatSubscription>;
};

export type SubscriptionStoreBackend = {
  backendName: string;
  loadStore: () => Promise<SubscriptionStore>;
  saveStore: (store: SubscriptionStore) => Promise<void>;
};

const FILE_STORE_PATH = resolve(process.cwd(), process.env.STORE_FILE ?? ".data/tg-watchers.json");
const DATABASE_URL = process.env.DATABASE_URL;

// ─── Connection pool (created once, reused for every query) ──────────────────

let _pool: Pool | null = null;
let _tableReady = false;

function getPool(): Pool {
  if (_pool) return _pool;

  if (!DATABASE_URL) throw new Error("DATABASE_URL is not configured");

  // Parse manually so pg-connection-string never sees sslmode=require,
  // which it treats as verify-full and rejects DO's self-signed cert.
  const u = new URL(DATABASE_URL.replace(/^postgres:\/\//, "postgresql://"));
  _pool = new Pool({
    host: u.hostname,
    port: u.port ? parseInt(u.port, 10) : 5432,
    database: u.pathname.replace(/^\//, ""),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    ssl: { rejectUnauthorized: false },
    min: 1,
    max: 3,
    idleTimeoutMillis: 30_000,
  });

  return _pool;
}

async function ensureTable(): Promise<void> {
  if (_tableReady) return;
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS bot_subscriptions (
      chat_id TEXT PRIMARY KEY,
      data    JSONB NOT NULL
    )
  `);
  _tableReady = true;
}

// ─── Store normalizer ─────────────────────────────────────────────────────────

function defaultSettings(): AlertSettings {
  return { minRewardDelta: 0, cooldownSeconds: 60, lastNotifiedAtByWallet: {} };
}

function normalizeStore(raw: unknown): SubscriptionStore {
  const fallback: SubscriptionStore = { chats: {} };
  if (!raw || typeof raw !== "object") return fallback;

  const inputChats = (raw as { chats?: unknown }).chats;
  if (!inputChats || typeof inputChats !== "object") return fallback;

  const chats: Record<string, ChatSubscription> = {};
  for (const [chatId, value] of Object.entries(inputChats)) {
    const entry = value as { wallets?: unknown; settings?: Partial<AlertSettings> };
    const wallets = Array.isArray(entry.wallets)
      ? entry.wallets.filter((item): item is string => typeof item === "string")
      : [];

    const settings: AlertSettings = {
      minRewardDelta:
        typeof entry.settings?.minRewardDelta === "number" && Number.isFinite(entry.settings.minRewardDelta)
          ? entry.settings.minRewardDelta : 0,
      cooldownSeconds:
        typeof entry.settings?.cooldownSeconds === "number" && Number.isFinite(entry.settings.cooldownSeconds)
          ? Math.max(0, Math.floor(entry.settings.cooldownSeconds)) : 60,
      lastNotifiedAtByWallet:
        entry.settings?.lastNotifiedAtByWallet && typeof entry.settings.lastNotifiedAtByWallet === "object"
          ? Object.fromEntries(
              Object.entries(entry.settings.lastNotifiedAtByWallet).filter(
                ([k, v]) => typeof k === "string" && typeof v === "number" && Number.isFinite(v),
              ),
            )
          : {},
    };

    const rawTags = (entry as { walletTags?: unknown }).walletTags;
    const walletTags: Record<string, string> =
      rawTags && typeof rawTags === "object" && !Array.isArray(rawTags)
        ? Object.fromEntries(
            Object.entries(rawTags).filter(
              ([k, v]) => typeof k === "string" && typeof v === "string" && v.trim().length > 0,
            ).map(([k, v]) => [k, (v as string).trim()]),
          )
        : {};

    chats[chatId] = { wallets, walletTags, settings };
  }

  return { chats };
}

// ─── File backend ─────────────────────────────────────────────────────────────

async function loadFromFile(): Promise<SubscriptionStore> {
  try {
    const raw = await readFile(FILE_STORE_PATH, "utf8");
    return normalizeStore(JSON.parse(raw));
  } catch {
    return { chats: {} };
  }
}

async function saveToFile(store: SubscriptionStore): Promise<void> {
  await mkdir(dirname(FILE_STORE_PATH), { recursive: true });
  await writeFile(FILE_STORE_PATH, JSON.stringify(store, null, 2), "utf8");
}

// ─── Postgres backend ─────────────────────────────────────────────────────────

async function loadFromPostgres(): Promise<SubscriptionStore> {
  await ensureTable();
  const result = await getPool().query<{ chat_id: string; data: unknown }>(
    "SELECT chat_id, data FROM bot_subscriptions",
  );

  const chats: Record<string, ChatSubscription> = {};
  for (const row of result.rows) {
    const normalized = normalizeStore({ chats: { [row.chat_id]: row.data } });
    if (normalized.chats[row.chat_id]) {
      chats[row.chat_id] = normalized.chats[row.chat_id];
    }
  }
  return { chats };
}

async function saveToPostgres(store: SubscriptionStore): Promise<void> {
  await ensureTable();
  const pool = getPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM bot_subscriptions");
    for (const [chatId, value] of Object.entries(store.chats)) {
      await client.query(
        "INSERT INTO bot_subscriptions (chat_id, data) VALUES ($1, $2::jsonb)",
        [chatId, JSON.stringify(value)],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createSubscriptionStoreBackend(): SubscriptionStoreBackend {
  if (DATABASE_URL) {
    return { backendName: "postgres", loadStore: loadFromPostgres, saveStore: saveToPostgres };
  }
  return { backendName: "file", loadStore: loadFromFile, saveStore: saveToFile };
}
