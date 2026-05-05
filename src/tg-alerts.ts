import type { ListStakePositionsWithRewardsResult, SimpleStakePositionWithRewards } from "@printr/sdk";

export type AlertSettings = {
  minRewardDelta: number;
  cooldownSeconds: number;
  lastNotifiedAtByWallet: Record<string, number>;
};

export type WalletSnapshot = {
  hash: string;
  summary: string;
  printrUrl: string;
  positionsByKey: Record<string, PositionState>;
};

export type PositionState = {
  key: string;
  telecoinId: string;
  telecoinAddress: string;
  telecoinChainId: string;
  quoteAddress: string;
  quoteChainId: string;
  creationTx: string;
  positionAccount: string;  // CAIP-10 of the on-chain staking position account
  isClosed: boolean;
  stakedAmount: number;
  unlocksAt: string;
  quoteReward: number;
  telecoinReward: number;
  claimedQuoteReward: number;
  claimedTelecoinReward: number;
};

type WalletDiff = {
  opened: string[];
  closed: string[];
  quoteDeltaByToken: Map<string, { label: string; delta: number }>;
  telecoinDeltaByToken: Map<string, { label: string; delta: number }>;
  changedRewardPositions: number;
};

// ─── Known token symbols ────────────────────────────────────────────────────

const KNOWN_SYMBOLS: Record<string, string> = {
  // Solana
  "So11111111111111111111111111111111111111112": "SOL",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": "USDC",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": "USDT",
  // EVM native
  "0x0000000000000000000000000000000000000000": "ETH",
  "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE": "ETH",
  // USDC on Base/ETH
  "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913": "USDC",
  "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48": "USDC",
};

function tokenSymbol(address: string): string {
  return KNOWN_SYMBOLS[address] ?? "";
}

function shortTokenAddr(address: string): string {
  if (!address || address === "unknown") return "unknown";
  return address.length > 14
    ? `${address.slice(0, 6)}...${address.slice(-4)}`
    : address;
}

function tokenLabel(address: string): string {
  return tokenSymbol(address) || shortTokenAddr(address);
}

function explorerUrl(address: string, chainId: string): string {
  if (chainId.startsWith("solana:")) {
    return `https://dexscreener.com/solana/${address}`;
  }
  const evmChain = chainId.match(/^eip155:(\d+)/)?.[1];
  const explorers: Record<string, string> = {
    "1": `https://etherscan.io/token/${address}`,
    "8453": `https://basescan.org/token/${address}`,
    "137": `https://polygonscan.com/token/${address}`,
    "42161": `https://arbiscan.io/token/${address}`,
  };
  return explorers[evmChain ?? ""] ?? `https://dexscreener.com/search?q=${address}`;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function toNum(raw: string | undefined): number {
  const parsed = Number(raw ?? "0");
  return Number.isFinite(parsed) ? parsed : 0;
}

function positionKey(position: SimpleStakePositionWithRewards): string {
  const telecoinId = position.info?.telecoinId ?? "unknown";
  const creationTx = position.info?.creationTx ?? "unknown";
  return `${telecoinId}:${creationTx}`;
}

function toState(position: SimpleStakePositionWithRewards): PositionState {
  const quoteAsset = position.claimableQuoteRewards?.asset;
  const teleAsset = position.claimableTelecoinRewards?.asset;
  const posAcct = position.info?.position;
  return {
    key: positionKey(position),
    telecoinId: position.info?.telecoinId ?? "unknown",
    telecoinAddress: teleAsset?.address ?? position.info?.telecoinId ?? "unknown",
    telecoinChainId: teleAsset?.chainId ?? "",
    quoteAddress: quoteAsset?.address ?? "",
    quoteChainId: quoteAsset?.chainId ?? "",
    creationTx: position.info?.creationTx ?? "unknown",
    positionAccount: posAcct ? `${posAcct.chainId}:${posAcct.address}` : "",
    isClosed: Boolean(position.info?.wasClosed),
    stakedAmount: toNum(position.info?.staked?.amount?.display),
    unlocksAt: position.info?.unlocksAt ?? "",
    quoteReward: toNum(position.claimableQuoteRewards?.amount?.display),
    telecoinReward: toNum(position.claimableTelecoinRewards?.amount?.display),
    claimedQuoteReward: toNum(position.claimedQuoteRewards?.amount?.display),
    claimedTelecoinReward: toNum(position.claimedTelecoinRewards?.amount?.display),
  };
}

function describePosition(position: PositionState): string {
  return `${shortTokenAddr(position.telecoinAddress)}:${position.creationTx.slice(0, 8)}...`;
}

function positionFingerprint(position: PositionState): string {
  return [
    position.telecoinId,
    position.creationTx,
    position.isClosed ? "1" : "0",
    position.quoteReward.toFixed(12),
    position.telecoinReward.toFixed(12),
  ].join("|");
}

function formatDate(raw: string): string {
  if (!raw) return "—";
  try {
    const ts = Number(raw);
    const date = Number.isFinite(ts) && ts > 1_000_000_000
      ? new Date(ts * 1000)
      : new Date(raw);
    return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  } catch {
    return "—";
  }
}

function formatNum(n: number): string {
  if (n === 0) return "0";
  if (Math.abs(n) < 0.0001) return n.toExponential(4);
  if (Math.abs(n) < 1) return n.toFixed(6);
  return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function getNetworkName(wallet: string): string {
  if (wallet.startsWith("solana:")) return "Solana";
  const m = wallet.match(/^eip155:(\d+):/);
  if (m) {
    const chains: Record<string, string> = {
      "1": "Ethereum", "8453": "Base", "137": "Polygon", "42161": "Arbitrum",
    };
    return chains[m[1]] ?? `Chain ${m[1]}`;
  }
  return "Unknown";
}

function extractAddress(wallet: string): string {
  const parts = wallet.split(":");
  return parts.length >= 3 ? parts[parts.length - 1] : wallet;
}

function shortAddr(wallet: string): string {
  const addr = extractAddress(wallet);
  return addr.length > 16 ? `${addr.slice(0, 6)}...${addr.slice(-6)}` : addr;
}

function printrUrl(wallet: string): string {
  return `https://app.printr.money/profile/${extractAddress(wallet)}`;
}

// ─── Summary builder ────────────────────────────────────────────────────────

function buildSummary(wallet: string, states: PositionState[], tag?: string): string {
  const sorted = [...states].sort((a, b) => a.key.localeCompare(b.key));
  const openCount = sorted.filter((p) => !p.isClosed).length;
  const closedCount = sorted.length - openCount;

  // Group positions by telecoin token
  const byToken = new Map<string, PositionState[]>();
  for (const p of sorted) {
    const group = byToken.get(p.telecoinId) ?? [];
    group.push(p);
    byToken.set(p.telecoinId, group);
  }

  const lines: string[] = [
    `━━━━━━━━━━━━━━━━`,
    tag ? `📡  <b>${getNetworkName(wallet)}</b>  ·  ${tag}` : `📡  <b>${getNetworkName(wallet)}</b>`,
    `<code>${shortAddr(wallet)}</code>`,
    `━━━━━━━━━━━━━━━━`,
    ``,
    `<b>${sorted.length} Position${sorted.length !== 1 ? "s" : ""}</b>  ·  ${openCount} open  ·  ${closedCount} closed`,
  ];

  // Per-token sections
  for (const [, positions] of byToken) {
    const sample = positions[0];
    const qLabel = tokenLabel(sample.quoteAddress);
    const tLabel = tokenLabel(sample.telecoinAddress);
    const tUrl = explorerUrl(sample.telecoinAddress, sample.telecoinChainId);
    const openPositions = positions.filter((p) => !p.isClosed);
    const totalStaked = positions.reduce((s, p) => s + p.stakedAmount, 0);
    const tokenQuote = positions.reduce((s, p) => s + p.quoteReward, 0);
    const tokenTele = positions.reduce((s, p) => s + p.telecoinReward, 0);
    const tokenClaimedQuote = positions.reduce((s, p) => s + p.claimedQuoteReward, 0);
    const tokenClaimedTele = positions.reduce((s, p) => s + p.claimedTelecoinReward, 0);

    // Earliest unlock date among open positions
    const unlockDates = openPositions
      .map((p) => p.unlocksAt)
      .filter(Boolean)
      .sort();
    const nextUnlock = unlockDates[0] ? formatDate(unlockDates[0]) : "—";

    lines.push(``);
    lines.push(`<a href="${tUrl}"><b>${tLabel}</b></a>  ·  ${openPositions.length} open position${openPositions.length !== 1 ? "s" : ""}`);
    if (totalStaked > 0) {
      // Omit token label on staked — it's already shown in the header above
      lines.push(`  Staked:   <b>${formatNum(totalStaked)}</b>`);
    }
    lines.push(`  Unlocks:  <b>${nextUnlock}</b>`);
    lines.push(`  Earned:   <b>${formatNum(tokenQuote)} ${qLabel}</b>`);
    if (tokenTele > 0) {
      lines.push(`  Earned:   <b>${formatNum(tokenTele)} ${tLabel}</b>`);
    }
    if (tokenClaimedQuote > 0) {
      lines.push(`  Claimed:  <b>${formatNum(tokenClaimedQuote)} ${qLabel}</b>`);
    }
    if (tokenClaimedTele > 0) {
      lines.push(`  Claimed:  <b>${formatNum(tokenClaimedTele)} ${tLabel}</b>`);
    }
  }

  // Grand totals (only if multiple tokens or useful summary)
  if (byToken.size > 1) {
    const quoteTotals = new Map<string, number>();
    const tokenTotals = new Map<string, number>();
    for (const p of sorted) {
      const qLabel = tokenLabel(p.quoteAddress);
      const tLabel = tokenLabel(p.telecoinAddress);
      quoteTotals.set(qLabel, (quoteTotals.get(qLabel) ?? 0) + p.quoteReward);
      tokenTotals.set(tLabel, (tokenTotals.get(tLabel) ?? 0) + p.telecoinReward);
    }

    lines.push(``);
    lines.push(`<b>Total Claimable</b>`);
    for (const [label, total] of quoteTotals) {
      lines.push(`${label}  <b>${formatNum(total)}</b>`);
    }
    for (const [label, total] of tokenTotals) {
      if (total > 0) lines.push(`${label}  <b>${formatNum(total)}</b>`);
    }
  }

  lines.push(``);
  lines.push(`━━━━━━━━━━━━━━━━`);

  return lines.join("\n");
}

// ─── Exports ─────────────────────────────────────────────────────────────────

export function createWalletSnapshot(
  wallet: string,
  result: ListStakePositionsWithRewardsResult,
  tag?: string,
): WalletSnapshot {
  const states = result.positions.map(toState);
  const sorted = [...states].sort((a, b) => a.key.localeCompare(b.key));

  const positionsByKey: Record<string, PositionState> = {};
  for (const state of sorted) {
    positionsByKey[state.key] = state;
  }

  const hash = sorted.map(positionFingerprint).join("\n");
  const summary = buildSummary(wallet, sorted, tag);

  return { hash, summary, printrUrl: printrUrl(wallet), positionsByKey };
}

export function defaultAlertSettings(): AlertSettings {
  return {
    minRewardDelta: 0,
    cooldownSeconds: 60,
    lastNotifiedAtByWallet: {},
  };
}

function buildDiff(previous: WalletSnapshot, current: WalletSnapshot): WalletDiff {
  const opened: string[] = [];
  const closed: string[] = [];
  const quoteDeltaByToken = new Map<string, { label: string; delta: number }>();
  const telecoinDeltaByToken = new Map<string, { label: string; delta: number }>();
  let changedRewardPositions = 0;

  function addQuoteDelta(pos: PositionState, delta: number): void {
    const label = tokenLabel(pos.quoteAddress);
    const existing = quoteDeltaByToken.get(label) ?? { label, delta: 0 };
    existing.delta += delta;
    quoteDeltaByToken.set(label, existing);
  }

  function addTelecoinDelta(pos: PositionState, delta: number): void {
    const label = tokenLabel(pos.telecoinAddress);
    const existing = telecoinDeltaByToken.get(label) ?? { label, delta: 0 };
    existing.delta += delta;
    telecoinDeltaByToken.set(label, existing);
  }

  for (const nowState of Object.values(current.positionsByKey)) {
    const prevState = previous.positionsByKey[nowState.key];
    if (!prevState) {
      opened.push(describePosition(nowState));
      addQuoteDelta(nowState, nowState.quoteReward);
      addTelecoinDelta(nowState, nowState.telecoinReward);
      changedRewardPositions += 1;
      continue;
    }

    if (!prevState.isClosed && nowState.isClosed) {
      closed.push(describePosition(nowState));
    }

    const quoteDelta = nowState.quoteReward - prevState.quoteReward;
    const teleDelta = nowState.telecoinReward - prevState.telecoinReward;
    if (Math.abs(quoteDelta) > 0 || Math.abs(teleDelta) > 0) {
      addQuoteDelta(nowState, quoteDelta);
      addTelecoinDelta(nowState, teleDelta);
      changedRewardPositions += 1;
    }
  }

  for (const prevState of Object.values(previous.positionsByKey)) {
    if (!current.positionsByKey[prevState.key] && !prevState.isClosed) {
      closed.push(describePosition(prevState));
    }
  }

  return { opened, closed, quoteDeltaByToken, telecoinDeltaByToken, changedRewardPositions };
}

export function shouldNotifyForChange(
  previous: WalletSnapshot,
  current: WalletSnapshot,
  settings: AlertSettings,
): { shouldNotify: boolean; reason: string; diffMessage: string } {
  const diff = buildDiff(previous, current);

  const hasStructuralChange = diff.opened.length > 0 || diff.closed.length > 0;
  const maxDelta = Math.max(
    ...[...diff.quoteDeltaByToken.values(), ...diff.telecoinDeltaByToken.values()].map((t) =>
      Math.abs(t.delta),
    ),
    0,
  );
  const passesThreshold = maxDelta >= settings.minRewardDelta;

  if (!hasStructuralChange && !passesThreshold) {
    return { shouldNotify: false, reason: "below-threshold", diffMessage: "" };
  }

  const lines: string[] = [];
  if (diff.opened.length > 0) {
    lines.push(`<b>New:</b> ${diff.opened.slice(0, 5).join(", ")}${diff.opened.length > 5 ? "..." : ""}`);
  }
  if (diff.closed.length > 0) {
    lines.push(`<b>Closed:</b> ${diff.closed.slice(0, 5).join(", ")}${diff.closed.length > 5 ? "..." : ""}`);
  }

  const deltaLines: string[] = [];
  for (const { label, delta } of diff.quoteDeltaByToken.values()) {
    const sign = delta >= 0 ? "+" : "";
    deltaLines.push(`${label} ${sign}${formatNum(delta)}`);
  }
  for (const { label, delta } of diff.telecoinDeltaByToken.values()) {
    const sign = delta >= 0 ? "+" : "";
    deltaLines.push(`${label} ${sign}${formatNum(delta)}`);
  }

  if (deltaLines.length > 0) {
    lines.push(`<b>Rewards:</b> ${deltaLines.join("  ·  ")}`);
  }
  lines.push(`<i>${diff.changedRewardPositions} position(s) updated</i>`);

  return {
    shouldNotify: true,
    reason: hasStructuralChange ? "structure-changed" : "reward-threshold",
    diffMessage: lines.join("\n"),
  };
}

export function isCooldownActive(wallet: string, settings: AlertSettings, nowMs: number): boolean {
  const last = settings.lastNotifiedAtByWallet[wallet] ?? 0;
  if (settings.cooldownSeconds <= 0) return false;
  return (nowMs - last) < settings.cooldownSeconds * 1000;
}

export function markNotified(wallet: string, settings: AlertSettings, nowMs: number): void {
  settings.lastNotifiedAtByWallet[wallet] = nowMs;
}
