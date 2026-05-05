import bs58 from "bs58";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";

export type AddressStats = {
  address: string;
  signatureCount: number;
  grossVolumeSol: number;
  netFlowSol: number;
};

export type WalletCheckResult = {
  stats?: AddressStats;
  error?: string;
};

export function createConnection(rpcUrl: string): Connection {
  return new Connection(rpcUrl, "confirmed");
}

export function parseSecretKey(raw: string): Uint8Array {
  const value = raw.trim();
  if (!value) {
    throw new Error("Empty secret key");
  }

  if (value.startsWith("[") && value.endsWith("]")) {
    const parsed = JSON.parse(value) as number[];
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("Invalid JSON key format");
    }
    return Uint8Array.from(parsed);
  }

  if (/^\d+(,\d+)+$/.test(value)) {
    const bytes = value.split(",").map((part) => Number(part.trim()));
    return Uint8Array.from(bytes);
  }

  return bs58.decode(value);
}

export function getKeypair(secret: string): Keypair {
  return Keypair.fromSecretKey(parseSecretKey(secret));
}

export async function fetchStats(connection: Connection, address: PublicKey, limit: number): Promise<AddressStats> {
  const signatures = await connection.getSignaturesForAddress(address, { limit });
  if (signatures.length === 0) {
    return {
      address: address.toBase58(),
      signatureCount: 0,
      grossVolumeSol: 0,
      netFlowSol: 0,
    };
  }

  const txs = await connection.getParsedTransactions(
    signatures.map((signature) => signature.signature),
    { maxSupportedTransactionVersion: 0 }
  );

  let grossLamports = 0;
  let netLamports = 0;
  const addressBase58 = address.toBase58();

  for (const tx of txs) {
    if (!tx) {
      continue;
    }
    const keys = tx.transaction.message.accountKeys.map((k) => k.pubkey.toBase58());
    const index = keys.indexOf(addressBase58);
    if (index === -1) {
      continue;
    }

    const pre = tx.meta?.preBalances?.[index] ?? 0;
    const post = tx.meta?.postBalances?.[index] ?? 0;
    const delta = post - pre;
    netLamports += delta;
    grossLamports += Math.abs(delta);
  }

  return {
    address: addressBase58,
    signatureCount: signatures.length,
    grossVolumeSol: grossLamports / LAMPORTS_PER_SOL,
    netFlowSol: netLamports / LAMPORTS_PER_SOL,
  };
}

export async function runWalletChecks(
  connection: Connection,
  secrets: string[],
  limit: number
): Promise<WalletCheckResult[]> {
  const results: WalletCheckResult[] = [];

  for (const secret of secrets) {
    try {
      const keypair = getKeypair(secret);
      const stats = await fetchStats(connection, keypair.publicKey, limit);
      results.push({ stats });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ error: message });
    }
  }

  return results;
}

export function formatStatRow(stat: AddressStats): string {
  return [
    `Address: ${stat.address}`,
    `Signatures scanned: ${stat.signatureCount}`,
    `Gross volume (SOL): ${stat.grossVolumeSol.toFixed(6)}`,
    `Net flow (SOL): ${stat.netFlowSol.toFixed(6)}`,
  ].join("\n");
}
