console.log("TG staking bot is starting up...");
import "dotenv/config";
import process from "node:process";
import { Markup, Telegraf } from "telegraf";
import {
  claimStakingRewards,
  formatStakingCaip10,
  listStakePositionsWithRewards,
  normalisePrivateKey,
  parseStakingCaip10,
  signAndSubmitEvm,
  type SimpleEvmPayload,
  type SimpleSolanaPayload,
} from "@printr/sdk";
import {
  Connection,
  Keypair,
  PublicKey,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import bs58 from "bs58";
import { privateKeyToAccount } from "viem/accounts";
import {
  createWalletSnapshot,
  defaultAlertSettings,
  isCooldownActive,
  markNotified,
  shouldNotifyForChange,
  type AlertSettings,
  type PositionState,
  type WalletSnapshot,
} from "./tg-alerts.js";
import {
  createSubscriptionStoreBackend,
  type SubscriptionStore,
} from "./subscription-store.js";

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
const POLL_INTERVAL_SECONDS = Number(process.env.POLL_INTERVAL_SECONDS ?? 30);
const DEFAULT_EVM_CHAIN_ID = process.env.DEFAULT_EVM_CHAIN_ID ?? "eip155:8453";
const DEFAULT_SOLANA_CHAIN_ID = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const TELEGRAM_BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME ?? "";
const OWNER_ID = Number(process.env.OWNER_TELEGRAM_ID ?? "0");
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";

// ─── Branding & optional feature config ──────────────────────────────────────
const BOT_NAME        = process.env.BOT_NAME         ?? "StakingBot";
const TOKEN_TICKER    = process.env.BOT_TOKEN_TICKER  ?? "";   // e.g. "$MYTOKEN"
const TOKEN_CA        = process.env.BOT_TOKEN_CA      ?? "";   // Solana contract address
const COMMUNITY_URL   = process.env.COMMUNITY_URL     ?? "";   // e.g. "https://t.me/mycommunity"
const LAUNCHER_URL    = process.env.LAUNCHER_BOT_URL  ?? "";   // e.g. "https://t.me/mylauncherbot"

// ─── Bot Solana keypair (relayer wallet — pays gas for claims) ─────────────────

let botKeypair: Keypair | null = null;
const rawBotKey = process.env.BOT_SOLANA_PRIVATE_KEY;
if (rawBotKey) {
  try {
    botKeypair = Keypair.fromSecretKey(bs58.decode(rawBotKey));
    console.log(`Claim relayer wallet: ${botKeypair.publicKey.toBase58()}`);
  } catch {
    console.warn("BOT_SOLANA_PRIVATE_KEY is set but could not be parsed — claiming disabled");
  }
} else {
  console.warn("BOT_SOLANA_PRIVATE_KEY not set — Solana claiming disabled");
}

// ─── Bot EVM account (relayer for ETH staking claims) ────────────────────────

let botEvmAddress: string | null = null;
let botEvmPrivateKey: string | null = null;
const rawEvmKey = process.env.BOT_EVM_PRIVATE_KEY;
if (rawEvmKey) {
  try {
    const normalised = normalisePrivateKey(rawEvmKey);
    const account = privateKeyToAccount(normalised);
    botEvmAddress = account.address;
    botEvmPrivateKey = normalised;
    console.log(`EVM claim relayer wallet: ${botEvmAddress}`);
  } catch {
    console.warn("BOT_EVM_PRIVATE_KEY is set but could not be parsed — EVM claiming disabled");
  }
} else {
  console.warn("BOT_EVM_PRIVATE_KEY not set — EVM claiming disabled");
}

// ─── Solana claim helpers ─────────────────────────────────────────────────────

const ATOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM_PROGRAM_ID  = new PublicKey("11111111111111111111111111111111");
const WSOL_MINT          = new PublicKey("So11111111111111111111111111111111111111112");
const SPL_TOKEN_PROGRAM  = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SPL_TOKEN_PROGRAM_STR = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

function getSolanaConnection(): Connection {
  return new Connection(SOLANA_RPC_URL, "confirmed");
}

/**
 * Rewrites the payload so the bot can sign and submit on behalf of the staker:
 *
 * 1. Drops the last instruction if it is an SPL-Token CloseAccount (WSOL→SOL unwrap)
 *    that requires the user's signature. Rewards land as WSOL; wallets handle that fine.
 * 2. Prepends a CreateIdempotent ATA instruction so the bot (not the user) pays WSOL
 *    account rent. When ClaimStakingRewards later tries to create the same ATA it is
 *    already there → idempotent no-op, zero lamports charged to the user slot.
 * 3. In every remaining instruction, replaces the account at index 0 (the user wallet
 *    marked isSigner=true) with the bot wallet so the bot can sign the whole tx.
 */
function buildRelayerInstructions(
  payload: SimpleSolanaPayload,
  userAddress: string,
  botPubkey: PublicKey,
): TransactionInstruction[] {
  let ixList = [...payload.ixs];

  // ── 1. Detect and drop the CloseAccount (WSOL unwrap) instruction ────────────
  let wsolAtaPubkey: PublicKey | null = null;
  const last = ixList[ixList.length - 1];
  if (
    last?.programId?.address === SPL_TOKEN_PROGRAM_STR &&
    last.accounts.length === 3 &&
    last.accounts[2]?.isSigner
  ) {
    wsolAtaPubkey = new PublicKey(last.accounts[0].pubkeyBase58);
    ixList = ixList.slice(0, -1); // drop CloseAccount
  }

  // ── 2. Prepend bot-funded WSOL ATA creation (idempotent) ────────────────────
  const preIxs: TransactionInstruction[] = [];
  if (wsolAtaPubkey) {
    preIxs.push(new TransactionInstruction({
      programId: ATOKEN_PROGRAM_ID,
      keys: [
        { pubkey: botPubkey,                        isSigner: true,  isWritable: true  }, // payer
        { pubkey: wsolAtaPubkey,                    isSigner: false, isWritable: true  }, // ATA
        { pubkey: new PublicKey(userAddress),       isSigner: false, isWritable: false }, // owner
        { pubkey: WSOL_MINT,                        isSigner: false, isWritable: false }, // mint
        { pubkey: SYSTEM_PROGRAM_ID,                isSigner: false, isWritable: false },
        { pubkey: SPL_TOKEN_PROGRAM,                isSigner: false, isWritable: false },
      ],
      data: Buffer.from([0x01]), // 0x01 = createIdempotent
    }));
  }

  // ── 3. Swap ix[0] from user wallet → bot wallet so bot can sign ──────────────
  const modifiedIxs = ixList.map((ix) => {
    if (!ix.programId) throw new Error("Missing programId");
    return new TransactionInstruction({
      programId: new PublicKey(ix.programId.address),
      keys: ix.accounts.map((acc, idx) => {
        if (idx === 0 && acc.pubkeyBase58 === userAddress && acc.isSigner) {
          return { pubkey: botPubkey, isSigner: true, isWritable: acc.isWritable };
        }
        return { pubkey: new PublicKey(acc.pubkeyBase58), isSigner: acc.isSigner, isWritable: acc.isWritable };
      }),
      data: Buffer.from(ix.dataBase64, "base64"),
    });
  });

  return [...preIxs, ...modifiedIxs];
}

/**
 * Like submitSolanaPayload but first rewrites the instructions via buildRelayerInstructions
 * so the bot wallet signs instead of the user wallet.
 */
async function submitRelayerPayload(
  payload: SimpleSolanaPayload,
  userWalletCaip10: string,
  payer: Keypair,
): Promise<string> {
  const connection = getSolanaConnection();
  const userAddress = userWalletCaip10.split(":").slice(2).join(":");
  const instructions = buildRelayerInstructions(payload, userAddress, payer.publicKey);

  const tableAccounts = payload.lookupTables.length > 0
    ? await Promise.all(
        payload.lookupTables.map(async (lt) => {
          const res = await connection.getAddressLookupTable(new PublicKey(lt.address));
          if (!res.value) throw new Error(`Lookup table not found: ${lt.address}`);
          return res.value;
        }),
      )
    : [];

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const message = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: blockhash,
    instructions,
  }).compileToV0Message(tableAccounts);

  const tx = new VersionedTransaction(message);
  tx.sign([payer]);

  try {
    const sig = await connection.sendTransaction(tx, { skipPreflight: false });
    await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    return sig;
  } catch (err: unknown) {
    const logs: string[] =
      (err as { logs?: string[] }).logs ??
      ((err as { transactionLogs?: string[] }).transactionLogs) ??
      [];
    if (logs.length > 0) {
      const relevant = logs.filter((l) => l.includes("Error") || l.includes("error") || l.includes("failed") || l.includes("Program log:")).slice(-6);
      const detail = relevant.length > 0 ? relevant.join("\n") : logs.slice(-3).join("\n");
      throw new Error(detail);
    }
    throw err;
  }
}

async function submitSolanaPayload(payload: SimpleSolanaPayload, payer: Keypair): Promise<string> {
  const connection = getSolanaConnection();
  const instructions = payload.ixs.map((ix) => {
    if (!ix.programId) throw new Error("Missing programId in instruction");
    return new TransactionInstruction({
      programId: new PublicKey(ix.programId.address),
      keys: ix.accounts.map((acc) => ({
        pubkey: new PublicKey(acc.pubkeyBase58),
        isSigner: acc.isSigner,
        isWritable: acc.isWritable,
      })),
      data: Buffer.from(ix.dataBase64, "base64"),
    });
  });

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();

  const tableAccounts = payload.lookupTables.length > 0
    ? await Promise.all(
        payload.lookupTables.map(async (lt) => {
          const res = await connection.getAddressLookupTable(new PublicKey(lt.address));
          if (!res.value) throw new Error(`Lookup table not found: ${lt.address}`);
          return res.value;
        }),
      )
    : [];

  const message = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: blockhash,
    instructions,
  }).compileToV0Message(tableAccounts);

  const tx = new VersionedTransaction(message);
  tx.sign([payer]);

  try {
    const sig = await connection.sendTransaction(tx, { skipPreflight: false });
    await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
    return sig;
  } catch (err: unknown) {
    // Extract simulation logs for a better error message
    const logs: string[] =
      (err as { logs?: string[] }).logs ??
      ((err as { transactionLogs?: string[] }).transactionLogs) ??
      [];
    if (logs.length > 0) {
      const relevant = logs.filter((l) => l.includes("Error") || l.includes("error") || l.includes("failed") || l.includes("Program log:")).slice(-6);
      const detail = relevant.length > 0 ? relevant.join("\n") : logs.slice(-3).join("\n");
      throw new Error(detail);
    }
    throw err;
  }
}

/**
 * Submit an EVM claim transaction from the bot relayer wallet.
 * Converts SimpleEvmPayload (from claimStakingRewards) into the EvmPayload
 * shape that signAndSubmitEvm expects, then signs and broadcasts.
 */
async function submitEvmClaim(payload: SimpleEvmPayload, privateKey: string): Promise<string> {
  if (!payload.targetContract) throw new Error("EVM payload missing targetContract");
  const { chainId, address: contractAddr } = payload.targetContract;
  const to = `${chainId}:${contractAddr}`;
  const result = await signAndSubmitEvm(
    {
      to,
      calldata: payload.calldata,
      value:    payload.msgValue,
      gas_limit: Number(payload.gasLimit),
    },
    privateKey,
  );
  if (result.status === "reverted") throw new Error(`EVM tx reverted (hash: ${result.tx_hash})`);
  return result.tx_hash;
}

/** For /diag_claim — returns human-readable payload info without submitting */
function describeSolanaPayload(payload: SimpleSolanaPayload, payerPubkey: string): string {
  const lines: string[] = [`Payer: ${payerPubkey}`, `Instructions: ${payload.ixs.length}`, `Lookup tables: ${payload.lookupTables.length}`];
  payload.ixs.forEach((ix, i) => {
    lines.push(`\nIx ${i}: program ${ix.programId?.address?.slice(0, 8) ?? "?"}…`);
    ix.accounts.forEach((acc) => {
      const flags = [acc.isSigner ? "SIGNER" : null, acc.isWritable ? "writable" : null].filter(Boolean).join(", ");
      lines.push(`  ${acc.pubkeyBase58.slice(0, 8)}…  ${flags || "readonly"}`);
    });
  });
  return lines.join("\n");
}

function claimablePositions(snapshot: WalletSnapshot): PositionState[] {
  return Object.values(snapshot.positionsByKey).filter(
    (p) => !p.isClosed && (p.quoteReward > 0 || p.telecoinReward > 0) && p.positionAccount !== "",
  );
}

function hasClaimablePositions(wallet: string, snapshot: WalletSnapshot): boolean {
  if (claimablePositions(snapshot).length === 0) return false;
  if (wallet.startsWith("solana:") && botKeypair !== null) return true;
  if (wallet.startsWith("eip155:") && botEvmPrivateKey !== null) return true;
  return false;
}

type PendingAction = "watch" | "alerts" | "cooldown" | "tag";

if (!TELEGRAM_BOT_TOKEN) {
  throw new Error("Missing TELEGRAM_BOT_TOKEN environment variable");
}
if (!Number.isFinite(POLL_INTERVAL_SECONDS) || POLL_INTERVAL_SECONDS < 10) {
  throw new Error("POLL_INTERVAL_SECONDS must be a number >= 10");
}

const bot = new Telegraf(TELEGRAM_BOT_TOKEN);
const storeBackend = createSubscriptionStoreBackend();
let store: SubscriptionStore = { chats: {} };
const snapshots = new Map<string, WalletSnapshot>();
const pendingActions = new Map<number, PendingAction>();
const pendingTagWallet = new Map<number, string>(); // chatId → wallet being tagged
const recentStartReplies = new Map<number, number>(); // deduplicate /start
let pollingInProgress = false;

// ─── Keyboards ────────────────────────────────────────────────────────────────

function mainKeyboard() {
  return Markup.keyboard([
    ["📊 Positions", "🔄 Refresh"],
    ["🔥 Burns",     "📈 Trending", "👛 Wallets"],
    ["🚀 Launch",    "⚙️ Alerts",   "❓ Help"],
  ]).resize().persistent();
}

function walletListInlineKeyboard(wallets: string[], tags: Record<string, string> = {}) {
  const rows = wallets.map((w, i) => [
    Markup.button.callback(walletDisplayName(w, tags[w]), `wp_${i}`),
    Markup.button.callback("✏️", `tg_${i}`),
    Markup.button.callback("✕", `wr_${i}`),
  ]);
  return Markup.inlineKeyboard(rows);
}

function walletPickerKeyboard(wallets: string[], tags: Record<string, string> = {}) {
  const rows = wallets.map((w, i) => [
    Markup.button.callback(`${i + 1}. ${walletDisplayName(w, tags[w])}`, `wp_${i}`),
  ]);
  return Markup.inlineKeyboard(rows);
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function walletDisplayName(wallet: string, tag?: string): string {
  const parts = wallet.split(":");
  const addr = parts.length >= 3 ? parts[parts.length - 1] : wallet;
  const short = addr.length > 14 ? `${addr.slice(0, 6)}...${addr.slice(-6)}` : addr;
  const network = wallet.startsWith("solana:") ? "Solana" : (() => {
    const m = wallet.match(/^eip155:(\d+):/);
    if (!m) return "";
    const names: Record<string, string> = { "1": "ETH", "8453": "Base", "137": "Polygon", "42161": "Arb" };
    return names[m[1]] ?? `Chain ${m[1]}`;
  })();
  const base = network ? `${short}  ${network}` : short;
  return tag ? `${tag}  ·  ${base}` : base;
}

function normalizeWalletInput(raw: string): string {
  const value = raw.trim();
  if (!value) throw new Error("Wallet address cannot be empty");
  if (value.split(":").length === 3) return formatStakingCaip10(parseStakingCaip10(value));
  if (value.startsWith("0x") && value.length >= 42) return formatStakingCaip10(parseStakingCaip10(`${DEFAULT_EVM_CHAIN_ID}:${value}`));
  if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return formatStakingCaip10(parseStakingCaip10(`${DEFAULT_SOLANA_CHAIN_ID}:${value}`));
  throw new Error("Unsupported format. Send a Solana base58 address, 0x EVM address, or CAIP-10.");
}

async function saveStore(): Promise<void> { await storeBackend.saveStore(store); }
function getChatWallets(chatId: number): string[] { return store.chats[String(chatId)]?.wallets ?? []; }

function ensureChatEntry(chatId: number): { wallets: string[]; walletTags: Record<string, string>; settings: AlertSettings } {
  const key = String(chatId);
  const existing = store.chats[key];
  if (existing) {
    if (!existing.settings) existing.settings = defaultAlertSettings();
    if (!existing.settings.lastNotifiedAtByWallet) existing.settings.lastNotifiedAtByWallet = {};
    if (!existing.walletTags) existing.walletTags = {};
    return existing;
  }
  const created = { wallets: [], walletTags: {}, settings: defaultAlertSettings() };
  store.chats[key] = created;
  return created;
}

function getChatTags(chatId: number): Record<string, string> {
  return ensureChatEntry(chatId).walletTags;
}

function getWalletTag(chatId: number, wallet: string): string | undefined {
  return ensureChatEntry(chatId).walletTags[wallet];
}

function setWalletTag(chatId: number, wallet: string, tag: string): void {
  ensureChatEntry(chatId).walletTags[wallet] = tag;
}

function removeWalletTag(chatId: number, wallet: string): void {
  delete ensureChatEntry(chatId).walletTags[wallet];
}

function getChatSettings(chatId: number): AlertSettings { return ensureChatEntry(chatId).settings; }

function addWallet(chatId: number, wallet: string): boolean {
  const chat = ensureChatEntry(chatId);
  if (chat.wallets.includes(wallet)) return false;
  chat.wallets = [...chat.wallets, wallet].sort((a, b) => a.localeCompare(b));
  return true;
}

function removeWalletByIndex(chatId: number, index: number): string | null {
  const key = String(chatId);
  const wallets = store.chats[key]?.wallets ?? [];
  if (index < 0 || index >= wallets.length) return null;
  const removed = wallets[index];
  store.chats[key].wallets = wallets.filter((_, i) => i !== index);
  return removed;
}

function flattenUniqueWatchedWallets(): string[] {
  const all = new Set<string>();
  for (const chat of Object.values(store.chats)) {
    for (const wallet of chat.wallets) all.add(wallet);
  }
  return [...all];
}

function clearPendingAction(chatId: number) { pendingActions.delete(chatId); pendingTagWallet.delete(chatId); }
function setPendingAction(chatId: number, action: PendingAction) { pendingActions.set(chatId, action); }
function getPendingAction(chatId: number): PendingAction | undefined { return pendingActions.get(chatId); }

async function ensurePrivateChat(ctx: any): Promise<boolean> {
  if (ctx.chat?.type === "private") return true;
  const hint = TELEGRAM_BOT_USERNAME ? `https://t.me/${TELEGRAM_BOT_USERNAME}` : "Open the bot in a direct message.";
  await ctx.reply(`Wallet tracking is only available in direct messages. ${hint}`);
  return false;
}

// ─── Core actions ─────────────────────────────────────────────────────────────

async function fetchWalletSnapshot(wallet: string, tag?: string): Promise<WalletSnapshot> {
  const owner = parseStakingCaip10(wallet);
  const allPositions: Awaited<ReturnType<typeof listStakePositionsWithRewards>>["positions"] = [];
  let cursor: string | undefined;
  do {
    const result = await listStakePositionsWithRewards({ owners: [owner], limit: 100, cursor });
    allPositions.push(...result.positions);
    cursor = result.nextCursor;
  } while (cursor);
  return createWalletSnapshot(wallet, { positions: allPositions, telecoinsById: {} }, tag);
}

async function sendPositionsForWallet(ctx: any, wallet: string): Promise<void> {
  try {
    await ctx.sendChatAction("typing");
    const chatId = ctx.chat?.id as number | undefined;
    const tag = chatId !== undefined ? getWalletTag(chatId, wallet) : undefined;
    const snapshot = await fetchWalletSnapshot(wallet, tag);
    snapshots.set(wallet, snapshot);
    const wallets = chatId !== undefined ? getChatWallets(chatId) : [];
    const walletIndex = wallets.indexOf(wallet);
    const canClaim = hasClaimablePositions(wallet, snapshot);
    await ctx.reply(snapshot.summary, {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...Markup.inlineKeyboard([[
        ...(walletIndex >= 0 ? [Markup.button.callback("🔄 Refresh", `rf_${walletIndex}`)] : []),
        ...(canClaim && walletIndex >= 0 ? [Markup.button.callback("🎁 Claim", `cl_${walletIndex}`)] : []),
        Markup.button.url("↗ View on Printr", snapshot.printrUrl),
      ]]),
    });
  } catch (error) {
    await ctx.reply(`Could not fetch positions for <code>${walletDisplayName(wallet)}</code>.\n<i>${error instanceof Error ? error.message : String(error)}</i>`, { parse_mode: "HTML" });
  }
}

function tokenSymbolFromState(pos: { telecoinAddress: string; telecoinId: string }): string {
  const KNOWN: Record<string, string> = {
    "So11111111111111111111111111111111111111112": "SOL",
    "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": "USDC",
    "0x0000000000000000000000000000000000000000": "ETH",
    "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE": "ETH",
  };
  return KNOWN[pos.telecoinAddress] || (pos.telecoinAddress.length > 10
    ? `${pos.telecoinAddress.slice(0, 6)}...${pos.telecoinAddress.slice(-4)}`
    : pos.telecoinAddress || pos.telecoinId.slice(0, 8));
}

type BurnDetail = {
  total_trades: number;
  total_burned?: { asset: { account: string }; display: string };
  total_bought_back?: { asset: { account: string }; display: string };
};

async function fetchBurnDetail(telecoinId: string, chain: string): Promise<BurnDetail> {
  const base = process.env.PRINTR_API_BASE_URL ?? "https://api-preview.printr.money";
  const apiKey = process.env.PRINTR_API_KEY;
  const res = await fetch(`${base}/v1/telecoin/buyback-burn-detail`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ telecoin_id: telecoinId, chain, limit: 5 }),
  });
  if (!res.ok) throw new Error(`Printr API ${res.status}`);
  return res.json() as Promise<BurnDetail>;
}

type TrendingToken = {
  tokenId: string;
  name: string;
  symbol: string;
  chains: string[];
};

// ─── Minimal protobuf encoder/decoder for ListTokens ─────────────────────────
// Only covers varint (wire=0) and LEN (wire=2) fields needed for this call.

function pbEncodeVarint(n: number): number[] {
  const bytes: number[] = [];
  while (n > 0x7f) { bytes.push((n & 0x7f) | 0x80); n >>>= 7; }
  bytes.push(n & 0x7f);
  return bytes;
}

function pbField(fieldNum: number, wireType: number, value: number | Uint8Array): number[] {
  const tag = (fieldNum << 3) | wireType;
  if (wireType === 0) return [...pbEncodeVarint(tag), ...pbEncodeVarint(value as number)];
  const data = value as Uint8Array;
  return [...pbEncodeVarint(tag), ...pbEncodeVarint(data.length), ...Array.from(data)];
}

function pbDecodeFields(data: Uint8Array): Map<number, Array<number | Uint8Array>> {
  const fields = new Map<number, Array<number | Uint8Array>>();
  let i = 0;
  while (i < data.length) {
    // decode tag varint
    let tag = 0; let shift = 0;
    while (i < data.length) { const b = data[i++]; tag |= (b & 0x7f) << shift; if (!(b & 0x80)) break; shift += 7; }
    const fieldNum = tag >>> 3;
    const wireType = tag & 0x7;
    if (wireType === 0) {
      let v = 0; shift = 0;
      while (i < data.length) { const b = data[i++]; v |= (b & 0x7f) << shift; if (!(b & 0x80)) break; shift += 7; }
      const arr = fields.get(fieldNum) ?? []; arr.push(v); fields.set(fieldNum, arr);
    } else if (wireType === 2) {
      let len = 0; shift = 0;
      while (i < data.length) { const b = data[i++]; len |= (b & 0x7f) << shift; if (!(b & 0x80)) break; shift += 7; }
      const arr = fields.get(fieldNum) ?? []; arr.push(data.slice(i, i + len)); i += len; fields.set(fieldNum, arr);
    } else { break; } // unsupported wire type — stop safely
  }
  return fields;
}

const _utf8 = new TextDecoder();
function pbStr(v: number | Uint8Array | undefined): string {
  return v instanceof Uint8Array ? _utf8.decode(v) : "";
}

function parseTokenInfo(bytes: Uint8Array): TrendingToken {
  const f = pbDecodeFields(bytes);
  const tokenId = pbStr((f.get(2) ?? [])[0]);         // field 2: token_id (string)
  const chainsRaw = (f.get(3) ?? []) as Uint8Array[];  // field 3: chains (repeated string)
  const chains = chainsRaw.map((b) => pbStr(b));
  let name = tokenId; let symbol = "?";
  const immBytes = (f.get(4) ?? [])[0];               // field 4: immutable_curve_params
  if (immBytes instanceof Uint8Array) {
    const pf = pbDecodeFields(immBytes);
    const n = pbStr((pf.get(5) ?? [])[0]);             // field 5: name
    const s = pbStr((pf.get(6) ?? [])[0]);             // field 6: symbol
    if (n) name = n; if (s) symbol = s;
  }
  return { tokenId, name, symbol, chains };
}

async function fetchTrendingTokens(limit = 10): Promise<TrendingToken[]> {
  // Call Backend.ListTokens via gRPC-Web binary protocol (same transport the SDK uses internally).
  // Request: sort=HOT(1), page_size=limit, has_deployments=true
  const protoBytes = new Uint8Array([
    ...pbField(2, 0, 1),      // sort: HOT = 1
    ...pbField(5, 0, limit),  // page_size
    ...pbField(8, 0, 1),      // has_deployments: true
  ]);

  // gRPC-Web frame: 1 flag byte (0=uncompressed) + 4-byte big-endian length + message
  const frame = new Uint8Array(5 + protoBytes.length);
  frame[0] = 0;
  new DataView(frame.buffer).setUint32(1, protoBytes.length, false);
  frame.set(protoBytes, 5);

  const backendUrl = process.env.PRINTR_BACKEND_URL ?? "https://api.printr.money";
  const res = await fetch(`${backendUrl}/printrfi.api.Backend/ListTokens`, {
    method: "POST",
    headers: { "Content-Type": "application/grpc-web+proto", "X-Grpc-Web": "1" },
    body: frame,
  });
  if (!res.ok) throw new Error(`Printr gRPC ${res.status}`);

  const body = new Uint8Array(await res.arrayBuffer());

  // Parse response frames (5-byte header + payload; skip trailer frames where flags & 0x80)
  const tokens: TrendingToken[] = [];
  let pos = 0;
  while (pos + 5 <= body.length) {
    const flags = body[pos];
    const msgLen = (body[pos + 1] << 24) | (body[pos + 2] << 16) | (body[pos + 3] << 8) | body[pos + 4];
    pos += 5;
    if (pos + msgLen > body.length) break;
    const msgBytes = body.slice(pos, pos + msgLen);
    pos += msgLen;
    if (flags & 0x80) continue; // trailer frame — skip

    // msgBytes is a ListTokensResponse: repeated TokenInfo tokens = 1
    const respFields = pbDecodeFields(msgBytes);
    const tokenMessages = (respFields.get(1) ?? []) as Uint8Array[];
    for (const t of tokenMessages) tokens.push(parseTokenInfo(t));
  }

  return tokens;
}

function formatChainLabel(caip2: string): string {
  if (caip2.startsWith("solana:")) return "SOL";
  const m = caip2.match(/^eip155:(\d+)/);
  if (m) {
    const names: Record<string, string> = { "1": "ETH", "8453": "Base", "137": "Polygon", "42161": "Arb" };
    return names[m[1]] ?? `Chain ${m[1]}`;
  }
  return caip2;
}

async function sendTrending(ctx: any): Promise<void> {
  await ctx.sendChatAction("typing");
  let tokens: TrendingToken[];
  try {
    tokens = await fetchTrendingTokens(10);
  } catch (error) {
    await ctx.reply(`Could not fetch trending tokens.\n<i>${error instanceof Error ? error.message : String(error)}</i>`, { parse_mode: "HTML" });
    return;
  }

  if (tokens.length === 0) {
    await ctx.reply("No trending tokens found right now. Try again soon.");
    return;
  }

  const lines: string[] = [
    `━━━━━━━━━━━━━━━━`,
    `📈  <b>Trending on Printr</b>`,
    `━━━━━━━━━━━━━━━━`,
    ``,
  ];

  tokens.forEach((t, i) => {
    const url = `https://app.printr.money/token/${t.tokenId}`;
    const chainLabels = t.chains.map(formatChainLabel).join(" · ");
    lines.push(`<b>${i + 1}.</b>  <a href="${url}"><b>${t.name}</b>  $${t.symbol}</a>`);
    if (chainLabels) lines.push(`     <i>${chainLabels}</i>`);
  });

  lines.push(``);
  lines.push(`━━━━━━━━━━━━━━━━`);

  await ctx.reply(lines.join("\n"), {
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    ...Markup.inlineKeyboard([[
      Markup.button.url("↗ Open Printr", "https://app.printr.money"),
    ]]),
  });
}

// ─── Polling ──────────────────────────────────────────────────────────────────

async function pollAndNotify(): Promise<void> {
  if (pollingInProgress) return;
  pollingInProgress = true;
  try {
    const watchedWallets = flattenUniqueWatchedWallets();
    if (watchedWallets.length === 0) return;

    // Fetch all wallets in parallel — no waiting for one before starting the next
    const results = await Promise.allSettled(
      watchedWallets.map(async (wallet) => {
        // Find a tag for this wallet from any subscribed chat
        const tag = Object.values(store.chats).find((c) => c.wallets.includes(wallet))?.walletTags?.[wallet];
        const snapshot = await fetchWalletSnapshot(wallet, tag);
        return { wallet, snapshot };
      }),
    );

    let shouldPersist = false;

    for (const result of results) {
      if (result.status === "rejected") continue;
      const { wallet, snapshot } = result.value;

      const previous = snapshots.get(wallet);
      snapshots.set(wallet, snapshot);
      if (!previous || previous.hash === snapshot.hash) continue;

      for (const [chatId, chat] of Object.entries(store.chats)) {
        if (!chat.wallets.includes(wallet)) continue;
        const settings = chat.settings ?? defaultAlertSettings();
        const diffDecision = shouldNotifyForChange(previous, snapshot, settings);
        if (!diffDecision.shouldNotify) continue;
        const nowMs = Date.now();
        if (isCooldownActive(wallet, settings, nowMs)) continue;
        markNotified(wallet, settings, nowMs);
        shouldPersist = true;
        await bot.telegram.sendMessage(
          Number(chatId),
          `<b>Staking Update</b>\n\n${diffDecision.diffMessage}\n\n${snapshot.summary}`,
          { parse_mode: "HTML", link_preview_options: { is_disabled: true } },
        );
      }
    }
    if (shouldPersist) await saveStore();
  } finally {
    pollingInProgress = false;
  }
}

// ─── /start ───────────────────────────────────────────────────────────────────

bot.start(async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  // Deduplicate: ignore if we already replied to this chat within 10s
  const now = Date.now();
  const lastReply = recentStartReplies.get(ctx.chat.id) ?? 0;
  if (now - lastReply < 10_000) return;
  recentStartReplies.set(ctx.chat.id, now);
  clearPendingAction(ctx.chat.id);

  const wallets = getChatWallets(ctx.chat.id);
  const isReturning = wallets.length > 0;

  if (isReturning) {
    await ctx.reply(
      `<b>Welcome back.</b>\n\n` +
      `You're tracking <b>${wallets.length}</b> wallet${wallets.length !== 1 ? "s" : ""}.\n\n` +
      `Tap <b>Positions</b> to view your latest rewards.\n\n` +
      `━━━━━━━━━━━━━━\n` +
      `${TOKEN_TICKER ? `<i>Powered by <b>${TOKEN_TICKER}</b></i>` : ""}`,
      { parse_mode: "HTML", ...mainKeyboard() },
    );
  } else {
    await ctx.reply(
      `<b>${BOT_NAME}</b>${TOKEN_TICKER ? `  <code>${TOKEN_TICKER}</code>` : ""}\n` +
      `<i>Staking alerts for Printr positions.</i>\n\n` +
      `Track rewards across Solana and EVM chains and get notified the moment they change.\n\n` +
      `━━━━━━━━━━━━━━\n` +
      `<b>Get started</b>\n` +
      `Tap <b>Wallets</b> or send /watch to add your first wallet.\n\n` +
      (TOKEN_TICKER && TOKEN_CA ? `<i>Powered by ${TOKEN_TICKER}</i>\n<code>${TOKEN_CA}</code>\n` : "") +
      (COMMUNITY_URL ? `<i>Questions? <a href="${COMMUNITY_URL}">Join our community</a></i>` : ""),
      { parse_mode: "HTML", ...mainKeyboard() },
    );
  }
});

// ─── /help ────────────────────────────────────────────────────────────────────

bot.help(async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  clearPendingAction(ctx.chat.id);
  await ctx.reply(
    "<b>Commands</b>\n\n" +
    "/watch <code>[address]</code> — add a wallet\n" +
    "/unwatch — remove a wallet\n" +
    "/list — view your wallets\n" +
    "/positions — fetch latest rewards\n" +
    "/alerts <code>[value]</code> — set min reward delta to trigger alerts\n" +
    "/cooldown <code>[seconds]</code> — set time between alerts\n" +
    "/refresh — poll all wallets now\n" +
    "/burns — buyback & burn stats for your tokens\n" +
    "/trending — hot tokens on Printr right now\n\n" +
    "━━━━━━━━━━━━━━\n" +
    TOKEN_TICKER ? `<i>Powered by <b>${TOKEN_TICKER}</b></i>` : "",
    { parse_mode: "HTML" },
  );
});

// ─── /ca (only registered if BOT_TOKEN_CA is set) ────────────────────────────

if (TOKEN_CA) {
  bot.command("ca", async (ctx) => {
    await ctx.reply(
      `<b>${TOKEN_TICKER || "Token"} Contract Address</b>\n\n` +
      `<code>${TOKEN_CA}</code>\n\n` +
      `<i>Solana · Tap the address to copy</i>`,
      { parse_mode: "HTML" },
    );
  });
}

// ─── /stats (owner only) ─────────────────────────────────────────────────────

bot.command("stats", async (ctx) => {
  if (!OWNER_ID || ctx.from?.id !== OWNER_ID) return;

  const chats = Object.entries(store.chats);
  const totalUsers = chats.length;
  const totalWallets = chats.reduce((sum, [, chat]) => sum + chat.wallets.length, 0);
  const activeUsers = chats.filter(([, chat]) => chat.wallets.length > 0).length;
  const uniqueWallets = flattenUniqueWatchedWallets().length;

  // Top users by wallet count
  const top = chats
    .filter(([, c]) => c.wallets.length > 0)
    .sort(([, a], [, b]) => b.wallets.length - a.wallets.length)
    .slice(0, 5)
    .map(([id, c]) => `  <code>${id}</code> — ${c.wallets.length} wallet${c.wallets.length !== 1 ? "s" : ""}`)
    .join("\n");

  await ctx.reply(
    `<b>📊 ${BOT_NAME} Stats</b>\n\n` +
    `Users (total):    <b>${totalUsers}</b>\n` +
    `Users (active):   <b>${activeUsers}</b>\n` +
    `Wallets tracked:  <b>${totalWallets}</b>\n` +
    `Unique wallets:   <b>${uniqueWallets}</b>\n\n` +
    `<b>Top users</b>\n${top || "  —"}`,
    { parse_mode: "HTML" },
  );
});

// ─── /diag_claim (owner-only) ────────────────────────────────────────────────

bot.command("diag_claim", async (ctx) => {
  if (!OWNER_ID || ctx.from?.id !== OWNER_ID) return;
  if (!botKeypair) { await ctx.reply("No bot keypair configured."); return; }

  const connection = getSolanaConnection();
  const lamports = await connection.getBalance(botKeypair.publicKey);
  const solBalance = (lamports / 1e9).toFixed(6);

  const wallets = getChatWallets(ctx.chat.id);
  if (wallets.length === 0) { await ctx.reply("No wallets tracked."); return; }

  const wallet = wallets[0];
  const snapshot = snapshots.get(wallet);
  if (!snapshot) { await ctx.reply("No snapshot — run Positions first."); return; }

  const positions = claimablePositions(snapshot);
  if (positions.length === 0) { await ctx.reply("No claimable positions."); return; }

  const pos = positions[0];
  const isEvmWallet = wallet.startsWith("eip155:");

  await ctx.reply(
    `<b>Solana relayer</b>\n` +
    `<code>${botKeypair.publicKey.toBase58()}</code>\n` +
    `Balance: <b>${solBalance} SOL</b>${lamports === 0 ? "  ⚠️ UNFUNDED" : ""}\n\n` +
    (botEvmAddress ? `<b>EVM relayer</b>\n<code>${botEvmAddress}</code>\n\n` : `⚠️ No EVM relayer configured\n\n`) +
    `<b>Position to claim (${isEvmWallet ? "EVM" : "Solana"}):</b>\n` +
    `positionAccount: <code>${pos.positionAccount}</code>\n` +
    `creationTx: <code>${pos.creationTx}</code>\n` +
    `quoteReward: ${pos.quoteReward}`,
    { parse_mode: "HTML" },
  );

  try {
    const positionCaip = parseStakingCaip10(pos.positionAccount);

    if (isEvmWallet) {
      // ── EVM diag ───────────────────────────────────────────────────────────
      if (!botEvmAddress || !botEvmPrivateKey) {
        await ctx.reply("EVM relayer not configured — set BOT_EVM_PRIVATE_KEY.");
        return;
      }
      const chainId = pos.positionAccount.split(":").slice(0, 2).join(":");
      const botPayerCaip = parseStakingCaip10(`${chainId}:${botEvmAddress}`);
      await ctx.reply(
        `<b>Calling claimStakingRewards (EVM):</b>\n` +
        `position: <code>${pos.positionAccount}</code>\n` +
        `payer (bot): <code>${chainId}:${botEvmAddress}</code>\n` +
        `creationTx: <code>${pos.creationTx}</code>`,
        { parse_mode: "HTML" },
      );
      const result = await claimStakingRewards({
        position: positionCaip,
        payer: botPayerCaip,
        creationTx: pos.creationTx,
      });
      if (!result.txPayload || result.txPayload.case !== "evm") {
        await ctx.reply(`txPayload case: ${result.txPayload?.case ?? "undefined"} — expected "evm"`);
        return;
      }
      const evmPayload = result.txPayload.value;
      await ctx.reply(
        `<b>EVM payload:</b>\n` +
        `targetContract: <code>${evmPayload.targetContract?.chainId}:${evmPayload.targetContract?.address}</code>\n` +
        `gasLimit: ${evmPayload.gasLimit}\n` +
        `msgValue: ${evmPayload.msgValue}\n` +
        `calldata: <code>${evmPayload.calldata.slice(0, 80)}…</code>`,
        { parse_mode: "HTML" },
      );
      await ctx.reply("⚠️ Diag only — not submitting EVM tx. Use 🎁 Claim to submit for real.");

    } else {
      // ── Solana diag ────────────────────────────────────────────────────────
      // ── Check whether the stored positionAccount exists on-chain ──────────
      if (pos.positionAccount) {
        try {
          const posAddr = pos.positionAccount.split(":").slice(2).join(":");
          const acctInfo = await connection.getAccountInfo(new PublicKey(posAddr));
          const onChainStatus = acctInfo
            ? `✅ exists  (${acctInfo.data.length} bytes, owner: ${acctInfo.owner.toBase58().slice(0, 8)}…)`
            : `❌ NOT FOUND on-chain`;
          await ctx.reply(`<b>stake_position on-chain check</b>\n<code>${posAddr}</code>\n${onChainStatus}`, { parse_mode: "HTML" });
        } catch (e) {
          await ctx.reply(`stake_position check failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }

      const ownerCaip = parseStakingCaip10(wallet);
      await ctx.reply(
        `<b>Calling claimStakingRewards (Solana):</b>\n` +
        `position (PDA):   <code>${pos.positionAccount}</code>\n` +
        `payer (user):     <code>${wallet}</code>\n` +
        `creationTx:       <code>${pos.creationTx}</code>`,
        { parse_mode: "HTML" },
      );
      const result = await claimStakingRewards({
        position: positionCaip,
        payer: ownerCaip,
        creationTx: pos.creationTx,
      });
      if (!result.txPayload || result.txPayload.case !== "solana") {
        await ctx.reply(`txPayload case: ${result.txPayload?.case ?? "undefined"}`);
        return;
      }
      const payload = result.txPayload.value;
      const fullDesc = payload.ixs.map((ix, i) => {
        const prog = ix.programId?.address ?? "?";
        const accts = ix.accounts.map((a, j) => {
          const flags = [a.isSigner ? "SGN" : null, a.isWritable ? "WR" : null].filter(Boolean).join("+") || "ro";
          return `  [${j}] ${a.pubkeyBase58}  ${flags}`;
        }).join("\n");
        return `Ix${i}  ${prog.slice(0, 12)}…\n${accts}`;
      }).join("\n\n");
      await ctx.reply(`<pre>${fullDesc.slice(0, 3800)}</pre>`, { parse_mode: "HTML" });

      const userAddress = wallet.split(":").slice(2).join(":");
      const relayerIxs = buildRelayerInstructions(payload, userAddress, botKeypair.publicKey);
      await ctx.reply(
        `<b>Relayer transform:</b> ${payload.ixs.length} raw → <b>${relayerIxs.length}</b> instructions\n` +
        `(bot: <code>${botKeypair.publicKey.toBase58().slice(0, 8)}…</code>  user: <code>${userAddress.slice(0, 8)}…</code>)`,
        { parse_mode: "HTML" },
      );

      const connection2 = getSolanaConnection();
      const tableAccounts = payload.lookupTables.length > 0
        ? await Promise.all(payload.lookupTables.map(async (lt) => {
            const res = await connection2.getAddressLookupTable(new PublicKey(lt.address));
            return res.value!;
          }))
        : [];
      const { blockhash } = await connection2.getLatestBlockhash();
      const simMessage = new TransactionMessage({
        payerKey: botKeypair.publicKey,
        recentBlockhash: blockhash,
        instructions: relayerIxs,
      }).compileToV0Message(tableAccounts);
      const simTx = new VersionedTransaction(simMessage);
      simTx.sign([botKeypair]);
      const simResult = await connection2.simulateTransaction(simTx, { commitment: "confirmed" });
      const logs = simResult.value.logs ?? [];
      const errLine = simResult.value.err ? `\nErr: ${JSON.stringify(simResult.value.err)}` : "";
      const logText = logs.join("\n").slice(0, 3000);
      await ctx.reply(`<b>Simulation logs:</b>${errLine}\n<pre>${logText}</pre>`, { parse_mode: "HTML" });
    }

  } catch (err) {
    await ctx.reply(`Error: ${err instanceof Error ? err.message : String(err)}`);
  }
});

// ─── /alerts & /cooldown ──────────────────────────────────────────────────────

bot.command("alerts", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  const payload = ctx.message.text.replace(/^\/alerts\s*/i, "").trim();
  const settings = getChatSettings(ctx.chat.id);
  if (!payload) {
    await ctx.reply(`Alert threshold is <b>${settings.minRewardDelta}</b>.\n\nSend <code>/alerts 0.5</code> to update it.`, { parse_mode: "HTML" });
    return;
  }
  const value = Number(payload);
  if (!Number.isFinite(value) || value < 0) { await ctx.reply("Must be a number ≥ 0."); return; }
  settings.minRewardDelta = value;
  await saveStore();
  await ctx.reply(`Alert threshold set to <b>${value}</b>.`, { parse_mode: "HTML" });
});

bot.command("cooldown", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  const payload = ctx.message.text.replace(/^\/cooldown\s*/i, "").trim();
  const settings = getChatSettings(ctx.chat.id);
  if (!payload) {
    await ctx.reply(`Cooldown is <b>${settings.cooldownSeconds}s</b>.\n\nSend <code>/cooldown 300</code> to update it.`, { parse_mode: "HTML" });
    return;
  }
  const value = Number(payload);
  if (!Number.isFinite(value) || value < 0) { await ctx.reply("Must be a number ≥ 0."); return; }
  settings.cooldownSeconds = Math.floor(value);
  await saveStore();
  await ctx.reply(`Cooldown set to <b>${settings.cooldownSeconds}s</b>.`, { parse_mode: "HTML" });
});

// ─── /watch & /unwatch ────────────────────────────────────────────────────────

bot.command("watch", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  const payload = ctx.message.text.replace(/^\/watch\s*/i, "").trim();
  if (!payload) {
    setPendingAction(ctx.chat.id, "watch");
    await ctx.reply("Send your wallet address.\n<i>Supports Solana, Ethereum, Base, Polygon, Arbitrum, or CAIP-10 format.</i>", { parse_mode: "HTML" });
    return;
  }
  clearPendingAction(ctx.chat.id);

  let normalized: string;
  try { normalized = normalizeWalletInput(payload); }
  catch (error) { await ctx.reply(`Invalid address — ${error instanceof Error ? error.message : String(error)}`); return; }

  const added = addWallet(ctx.chat.id, normalized);
  await saveStore();
  if (!added) { await ctx.reply(`Already tracking <code>${walletDisplayName(normalized)}</code>.`, { parse_mode: "HTML" }); return; }

  try {
    const snapshot = await fetchWalletSnapshot(normalized);
    snapshots.set(normalized, snapshot);
    await ctx.reply(`✓ <b>Wallet added</b>\n\n${snapshot.summary}`, { parse_mode: "HTML" });
  } catch {
    await ctx.reply(`✓ <b>Wallet added.</b> Positions will appear on the next refresh.`, { parse_mode: "HTML" });
  }
});

bot.command("unwatch", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  const wallets = getChatWallets(ctx.chat.id);
  if (wallets.length === 0) { await ctx.reply("No wallets tracked."); return; }
  await ctx.reply("<b>Select a wallet to remove:</b>", { parse_mode: "HTML", ...walletListInlineKeyboard(wallets, getChatTags(ctx.chat.id)) });
});

// ─── /list & /positions & /refresh ───────────────────────────────────────────

bot.command("list", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  const wallets = getChatWallets(ctx.chat.id);
  if (wallets.length === 0) { await ctx.reply("No wallets tracked. Use /watch to add one."); return; }
  await ctx.reply(
    `<b>Tracked Wallets</b>  (${wallets.length})\n\nTap to view positions, ✏️ to tag, or ✕ to remove.`,
    { parse_mode: "HTML", ...walletListInlineKeyboard(wallets, getChatTags(ctx.chat.id)) },
  );
});

bot.command("positions", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  const wallets = getChatWallets(ctx.chat.id);
  if (wallets.length === 0) { await ctx.reply("No wallets tracked. Use /watch to add one."); return; }
  clearPendingAction(ctx.chat.id);
  if (wallets.length === 1) { await sendPositionsForWallet(ctx, wallets[0]); return; }
  await ctx.reply(
    "<b>Select a wallet</b>",
    { parse_mode: "HTML", ...walletPickerKeyboard(wallets, getChatTags(ctx.chat.id)) },
  );
});

bot.command("refresh", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  const wallets = getChatWallets(ctx.chat.id);
  if (wallets.length === 0) { await ctx.reply("No wallets tracked."); return; }
  if (wallets.length === 1) { await sendPositionsForWallet(ctx, wallets[0]); return; }
  await ctx.reply(
    "<b>Select a wallet to refresh</b>",
    { parse_mode: "HTML", ...walletPickerKeyboard(wallets, getChatTags(ctx.chat.id)) },
  );
});

bot.command("trending", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  await sendTrending(ctx);
});

bot.command("burns", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  const wallets = getChatWallets(ctx.chat.id);
  if (wallets.length === 0) { await ctx.reply("No wallets tracked. Use /watch to add one."); return; }

  await ctx.sendChatAction("typing");

  // Auto-fetch any wallets not yet cached
  await Promise.allSettled(
    wallets
      .filter((w) => !snapshots.has(w))
      .map(async (w) => {
        const snap = await fetchWalletSnapshot(w);
        snapshots.set(w, snap);
      }),
  );

  // Derive CAIP-2 chain from a wallet string as fallback
  function caip2FromWallet(wallet: string): string {
    const parts = wallet.split(":");
    return parts.length >= 3 ? `${parts[0]}:${parts[1]}` : "";
  }

  // Collect unique telecoin+chain pairs from snapshots
  const pairs = new Map<string, { telecoinId: string; chain: string; label: string }>();
  for (const wallet of wallets) {
    const snap = snapshots.get(wallet);
    if (!snap) continue;
    const walletChain = caip2FromWallet(wallet);
    for (const pos of Object.values(snap.positionsByKey)) {
      if (!pos.telecoinId || pos.isClosed) continue;
      const chain = pos.telecoinChainId || pos.quoteChainId || walletChain;
      if (!chain) continue;
      const key = `${pos.telecoinId}:${chain}`;
      if (!pairs.has(key)) {
        pairs.set(key, { telecoinId: pos.telecoinId, chain, label: tokenSymbolFromState(pos) });
      }
    }
  }

  if (pairs.size === 0) {
    await ctx.reply("No open positions found in your tracked wallets.");
    return;
  }

  const results = await Promise.allSettled(
    [...pairs.values()].map(async ({ telecoinId, chain, label }) => {
      const detail = await fetchBurnDetail(telecoinId, chain);
      return { label, detail };
    }),
  );

  const lines: string[] = ["<b>🔥 Buyback &amp; Burn</b>\n"];
  let anyData = false;

  for (const result of results) {
    if (result.status === "rejected") {
      continue;
    }
    const { label, detail } = result.value;
    anyData = true;
    lines.push(`<b>${label}</b>`);
    if (detail.total_trades === 0 || (!detail.total_burned?.display && !detail.total_bought_back?.display)) {
      lines.push(`  No buyback &amp; burn activity yet.`);
    } else {
      if (detail.total_burned?.display) {
        lines.push(`  Burned:       <b>${detail.total_burned.display} ${label}</b>`);
      }
      if (detail.total_bought_back?.display) {
        lines.push(`  Bought back:  <b>${detail.total_bought_back.display}</b>`);
      }
      lines.push(`  Transactions: <b>${detail.total_trades}</b>`);
    }
    lines.push(``);
  }

  if (!anyData) {
    await ctx.reply("Could not fetch buyback & burn data. Try again in a moment.");
    return;
  }

  await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
});

// ─── Inline callbacks ─────────────────────────────────────────────────────────

bot.action(/^wp_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery("Fetching...");
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const index = parseInt((ctx.match as RegExpMatchArray)[1], 10);
  const wallets = getChatWallets(chatId);
  if (index >= wallets.length) { await ctx.reply("Wallet not found — it may have been removed."); return; }
  // Edit the picker message to a loading state, then send positions
  try {
    await ctx.editMessageText(
      `<i>Loading ${walletDisplayName(wallets[index])}...</i>`,
      { parse_mode: "HTML" },
    );
  } catch { /* not editable — that's fine */ }
  await sendPositionsForWallet(ctx, wallets[index]);
});

bot.action(/^wr_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery("Removed");
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const index = parseInt((ctx.match as RegExpMatchArray)[1], 10);
  const removed = removeWalletByIndex(chatId, index);
  if (!removed) { await ctx.reply("Wallet not found — it may have already been removed."); return; }
  await saveStore();
  // Edit the list message to confirm removal inline
  try {
    await ctx.editMessageText(
      `✓ Removed <code>${walletDisplayName(removed)}</code>.`,
      { parse_mode: "HTML" },
    );
  } catch {
    await ctx.reply(`Removed <code>${walletDisplayName(removed)}</code>.`, { parse_mode: "HTML" });
  }
});

bot.action(/^rf_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery("Refreshing…");
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const index = parseInt((ctx.match as RegExpMatchArray)[1], 10);
  const wallets = getChatWallets(chatId);
  if (index >= wallets.length) { await ctx.reply("Wallet not found — it may have been removed."); return; }
  await sendPositionsForWallet(ctx, wallets[index]);
});

bot.action(/^cl_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery("Processing claim…");
  const chatId = ctx.chat?.id;
  if (!chatId) return;

  if (!botKeypair) {
    await ctx.reply("Claiming is not configured. The bot relay wallet is missing.");
    return;
  }

  const index = parseInt((ctx.match as RegExpMatchArray)[1], 10);
  const wallets = getChatWallets(chatId);
  if (index >= wallets.length) { await ctx.reply("Wallet not found."); return; }
  const wallet = wallets[index];

  if (!wallet.startsWith("solana:")) {
    await ctx.reply("Claiming via bot is only supported for Solana wallets.");
    return;
  }

  const snapshot = snapshots.get(wallet);
  if (!snapshot) {
    await ctx.reply("No snapshot found — tap 🔄 Refresh first.");
    return;
  }

  const positions = claimablePositions(snapshot);
  if (positions.length === 0) {
    await ctx.reply("No claimable rewards found for this wallet.");
    return;
  }

  const tag = getWalletTag(chatId, wallet);
  const walletLabel = walletDisplayName(wallet, tag);

  const statusMsg = await ctx.reply(
    `⏳ Claiming rewards for <b>${walletLabel}</b>…\n<i>${positions.length} position${positions.length !== 1 ? "s" : ""} to process</i>`,
    { parse_mode: "HTML" },
  );

  const isSolana = wallet.startsWith("solana:");
  const isEvm    = wallet.startsWith("eip155:");

  if (isSolana && !botKeypair) {
    await ctx.reply("Solana relayer wallet not configured.");
    return;
  }
  if (isEvm && !botEvmPrivateKey) {
    await ctx.reply("EVM relayer wallet not configured.");
    return;
  }

  // Solana: position = on-chain PDA (DB lookup key), payer = user wallet (PDA derivation)
  // EVM:    position = on-chain position account, payer = bot EVM wallet (msg.sender)
  const ownerCaip    = parseStakingCaip10(wallet);

  const results: string[] = [];
  let successCount = 0;

  for (const pos of positions) {
    try {
      const positionCaip = parseStakingCaip10(pos.positionAccount);

      if (isSolana) {
        // ── Solana claim ──────────────────────────────────────────────────────
        const result = await claimStakingRewards({
          position: positionCaip, // PDA → backend DB lookup
          payer: ownerCaip,       // user wallet → wingman derives correct stake_position PDA
          creationTx: pos.creationTx,
        });
        if (!result.txPayload || result.txPayload.case !== "solana") {
          results.push(`⚠️ <code>${pos.creationTx.slice(0, 8)}…</code> — no Solana payload returned`);
          continue;
        }
        const sig = await submitRelayerPayload(result.txPayload.value, wallet, botKeypair!);
        const explorerUrl = `https://solscan.io/tx/${sig}`;
        results.push(`✅ <a href="${explorerUrl}">${sig.slice(0, 8)}…${sig.slice(-6)}</a>`);
        successCount++;

      } else if (isEvm) {
        // ── EVM claim ─────────────────────────────────────────────────────────
        // Extract chain ID from positionAccount (e.g. "eip155:8453:0x...")
        const chainId = pos.positionAccount.split(":").slice(0, 2).join(":");
        const botPayerCaip = parseStakingCaip10(`${chainId}:${botEvmAddress}`);
        const result = await claimStakingRewards({
          position: positionCaip, // position account → backend DB lookup
          payer: botPayerCaip,    // bot EVM wallet → becomes msg.sender
          creationTx: pos.creationTx,
        });
        if (!result.txPayload || result.txPayload.case !== "evm") {
          results.push(`⚠️ <code>${pos.creationTx.slice(0, 8)}…</code> — no EVM payload returned`);
          continue;
        }
        const txHash = await submitEvmClaim(result.txPayload.value, botEvmPrivateKey!);
        const evmChainNum = chainId.replace("eip155:", "");
        const explorers: Record<string, string> = {
          "1": "https://etherscan.io/tx",
          "8453": "https://basescan.org/tx",
          "137": "https://polygonscan.com/tx",
          "42161": "https://arbiscan.io/tx",
        };
        const explorerBase = explorers[evmChainNum] ?? "https://etherscan.io/tx";
        results.push(`✅ <a href="${explorerBase}/${txHash}">${txHash.slice(0, 10)}…${txHash.slice(-6)}</a>`);
        successCount++;

      } else {
        results.push(`⚠️ <code>${pos.creationTx.slice(0, 8)}…</code> — unsupported chain`);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      results.push(`❌ <code>${pos.creationTx.slice(0, 8)}…</code> — ${msg.slice(0, 120)}`);
    }
  }

  const summary = successCount === positions.length
    ? `✅ All ${successCount} claim${successCount !== 1 ? "s" : ""} submitted`
    : `${successCount}/${positions.length} claims succeeded`;

  await bot.telegram.editMessageText(
    chatId,
    (statusMsg as any).message_id,
    undefined,
    `<b>${summary}</b>\n\n${results.join("\n")}`,
    { parse_mode: "HTML", link_preview_options: { is_disabled: true } },
  );

  // Refresh the snapshot so rewards show as 0 after claiming
  if (successCount > 0) {
    try {
      const fresh = await fetchWalletSnapshot(wallet, tag);
      snapshots.set(wallet, fresh);
    } catch { /* non-critical */ }
  }
});

bot.action(/^tg_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  const chatId = ctx.chat?.id;
  if (!chatId) return;
  const index = parseInt((ctx.match as RegExpMatchArray)[1], 10);
  const wallets = getChatWallets(chatId);
  if (index >= wallets.length) { await ctx.reply("Wallet not found."); return; }
  const wallet = wallets[index];
  const currentTag = getWalletTag(chatId, wallet);
  pendingTagWallet.set(chatId, wallet);
  setPendingAction(chatId, "tag");
  const display = walletDisplayName(wallet);
  const hint = currentTag
    ? `Current tag: <b>${currentTag}</b>\n\nSend a new name, or <code>clear</code> to remove it.`
    : `Send a short name for <code>${display}</code>.\n<i>e.g. "Main", "Trading", "Cold"</i>`;
  await ctx.reply(hint, { parse_mode: "HTML" });
});

// ─── Free-text handler ────────────────────────────────────────────────────────

bot.on("text", async (ctx) => {
  if (!(await ensurePrivateChat(ctx))) return;
  const text = ctx.message.text.trim();
  if (text.startsWith("/")) return;

  // ── Persistent keyboard buttons ──────────────────────────────────────────
  if (text === "📊 Positions") {
    const wallets = getChatWallets(ctx.chat.id);
    if (wallets.length === 0) { await ctx.reply("No wallets tracked. Use /watch to add one."); return; }
    if (wallets.length === 1) { await sendPositionsForWallet(ctx, wallets[0]); return; }
    await ctx.reply("<b>Select a wallet</b>", { parse_mode: "HTML", ...walletPickerKeyboard(wallets, getChatTags(ctx.chat.id)) });
    return;
  }
  if (text === "🔄 Refresh") {
    const wallets = getChatWallets(ctx.chat.id);
    if (wallets.length === 0) { await ctx.reply("No wallets tracked. Use /watch to add one."); return; }
    if (wallets.length === 1) { await sendPositionsForWallet(ctx, wallets[0]); return; }
    await ctx.reply("<b>Select a wallet to refresh</b>", { parse_mode: "HTML", ...walletPickerKeyboard(wallets, getChatTags(ctx.chat.id)) });
    return;
  }
  if (text === "🔥 Burns") {
    ctx.message.text = "/burns";
    // Re-use the /burns logic by faking a command trigger
    const wallets = getChatWallets(ctx.chat.id);
    if (wallets.length === 0) { await ctx.reply("No wallets tracked. Use /watch to add one."); return; }
    await ctx.sendChatAction("typing");
    await Promise.allSettled(
      wallets.filter((w) => !snapshots.has(w)).map(async (w) => { snapshots.set(w, await fetchWalletSnapshot(w)); }),
    );
    const pairs = new Map<string, { telecoinId: string; chain: string; label: string }>();
    for (const wallet of wallets) {
      const snap = snapshots.get(wallet);
      if (!snap) continue;
      const parts = wallet.split(":");
      const walletChain = parts.length >= 3 ? `${parts[0]}:${parts[1]}` : "";
      for (const pos of Object.values(snap.positionsByKey)) {
        if (!pos.telecoinId || pos.isClosed) continue;
        const chain = pos.telecoinChainId || pos.quoteChainId || walletChain;
        const key = `${pos.telecoinId}:${chain}`;
        if (!pairs.has(key)) pairs.set(key, { telecoinId: pos.telecoinId, chain, label: tokenSymbolFromState(pos) });
      }
    }
    if (pairs.size === 0) { await ctx.reply("No open positions found. Try Positions first."); return; }
    const results = await Promise.allSettled(
      [...pairs.values()].map(async ({ telecoinId, chain, label }) => ({ label, detail: await fetchBurnDetail(telecoinId, chain) })),
    );
    const lines: string[] = ["<b>🔥 Buyback &amp; Burn</b>\n"];
    for (const r of results) {
      if (r.status === "rejected") continue;
      const { label, detail } = r.value;
      lines.push(`<b>${label}</b>`);
      if (detail.total_burned?.display) lines.push(`  Burned:       <b>${detail.total_burned.display} ${label}</b>`);
      if (detail.total_bought_back?.display) lines.push(`  Bought back:  <b>${detail.total_bought_back.display}</b>`);
      lines.push(`  Transactions: <b>${detail.total_trades}</b>`);
      lines.push(``);
    }
    await ctx.reply(lines.join("\n"), { parse_mode: "HTML" });
    return;
  }
  if (text === "📈 Trending") {
    await sendTrending(ctx);
    return;
  }
  if (text === "🚀 Launch") {
    if (!LAUNCHER_URL) { await ctx.reply("Token launcher not configured."); return; }
    await ctx.reply(
      `<b>🚀 Launch a Token</b>\n\n` +
      `Create and deploy your own token on Printr — no code required.\n\n` +
      `<a href="${LAUNCHER_URL}">Open Launcher →</a>`,
      { parse_mode: "HTML", link_preview_options: { is_disabled: true } },
    );
    return;
  }
  if (text === "👛 Wallets") {
    const wallets = getChatWallets(ctx.chat.id);
    if (wallets.length === 0) { await ctx.reply("No wallets tracked. Use /watch to add one."); return; }
    await ctx.reply(
      `<b>Tracked Wallets</b>  (${wallets.length})\n\nTap to view positions, ✏️ to tag, or ✕ to remove.`,
      { parse_mode: "HTML", ...walletListInlineKeyboard(wallets, getChatTags(ctx.chat.id)) },
    );
    return;
  }
  if (text === "⚙️ Alerts") {
    const settings = getChatSettings(ctx.chat.id);
    await ctx.reply(
      `<b>Alert Settings</b>\n\n` +
      `Threshold: <b>${settings.minRewardDelta}</b>  <i>(min reward delta to notify)</i>\n` +
      `Cooldown:  <b>${settings.cooldownSeconds}s</b>  <i>(min time between alerts)</i>\n\n` +
      `/alerts <code>[value]</code> — update threshold\n` +
      `/cooldown <code>[seconds]</code> — update cooldown`,
      { parse_mode: "HTML" },
    );
    return;
  }
  if (text === "❓ Help") {
    await ctx.reply(
      "<b>Commands</b>\n\n" +
      "/watch <code>[address]</code> — add a wallet\n" +
      "/unwatch — remove a wallet\n" +
      "/list — view your wallets\n" +
      "/positions — fetch latest rewards\n" +
      "/refresh — poll all wallets now\n" +
      "/burns — buyback &amp; burn stats\n" +
      "/trending — hot tokens on Printr right now\n" +
      "/alerts <code>[value]</code> — set min reward delta\n" +
      "/cooldown <code>[seconds]</code> — set alert cooldown",
      { parse_mode: "HTML" },
    );
    return;
  }

  const pending = getPendingAction(ctx.chat.id);
  if (!pending) {
    await ctx.reply("Use /help to see available commands.");
    return;
  }

  if (pending === "watch") {
    clearPendingAction(ctx.chat.id);
    let normalized: string;
    try { normalized = normalizeWalletInput(text); }
    catch (error) { await ctx.reply(`Invalid address — ${error instanceof Error ? error.message : String(error)}`); return; }

    const added = addWallet(ctx.chat.id, normalized);
    await saveStore();
    if (!added) { await ctx.reply(`Already tracking <code>${walletDisplayName(normalized)}</code>.`, { parse_mode: "HTML" }); return; }

    try {
      const snapshot = await fetchWalletSnapshot(normalized);
      snapshots.set(normalized, snapshot);
      await ctx.reply(`Wallet added.\n\n${snapshot.summary}`, { parse_mode: "HTML" });
    } catch {
      await ctx.reply("Wallet added. Could not fetch initial positions — they'll appear on the next refresh.");
    }
    return;
  }

  if (pending === "tag") {
    const wallet = pendingTagWallet.get(ctx.chat.id);
    clearPendingAction(ctx.chat.id);
    pendingTagWallet.delete(ctx.chat.id);
    if (!wallet) { await ctx.reply("Something went wrong. Try again from the Wallets list."); return; }
    if (text.toLowerCase() === "clear") {
      removeWalletTag(ctx.chat.id, wallet);
      await saveStore();
      await ctx.reply(`✓ Tag removed from <code>${walletDisplayName(wallet)}</code>.`, { parse_mode: "HTML" });
    } else if (text.length > 32) {
      await ctx.reply("Tag must be 32 characters or fewer. Try again.");
    } else {
      setWalletTag(ctx.chat.id, wallet, text);
      await saveStore();
      await ctx.reply(`✓ Tagged as <b>${text}</b>.`, { parse_mode: "HTML" });
    }
    return;
  }

  if (pending === "alerts") {
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) { await ctx.reply("Must be a number ≥ 0."); return; }
    const settings = getChatSettings(ctx.chat.id);
    settings.minRewardDelta = value;
    clearPendingAction(ctx.chat.id);
    await saveStore();
    await ctx.reply(`Alert threshold set to <b>${value}</b>.`, { parse_mode: "HTML" });
    return;
  }

  if (pending === "cooldown") {
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0) { await ctx.reply("Must be a number ≥ 0."); return; }
    const settings = getChatSettings(ctx.chat.id);
    settings.cooldownSeconds = Math.floor(value);
    clearPendingAction(ctx.chat.id);
    await saveStore();
    await ctx.reply(`Cooldown set to <b>${settings.cooldownSeconds}s</b>.`, { parse_mode: "HTML" });
  }
});

// ─── Startup ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  store = await storeBackend.loadStore();
  await bot.telegram.deleteWebhook({ drop_pending_updates: true });
  await bot.launch();
  console.log(`${BOT_NAME} started using ${storeBackend.backendName} store.`);
  setInterval(() => { void pollAndNotify(); }, POLL_INTERVAL_SECONDS * 1000);
  process.once("SIGINT",  () => { bot.stop("SIGINT");  process.exit(0); });
  process.once("SIGTERM", () => { bot.stop("SIGTERM"); process.exit(0); });
}

main().catch((error) => {
  console.error(`Bot failed to start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
