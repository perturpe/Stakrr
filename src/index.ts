import { createConnection, formatStatRow, runWalletChecks } from "./wallet.js";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { readFile } from "node:fs/promises";

type Config = {
  rpcUrl: string;
  limit: number;
  keysFile?: string;
  key?: string;
};

function parseArgs(argv: string[]): Config {
  const config: Config = {
    rpcUrl: process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com",
    limit: 100,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--rpc" && argv[i + 1]) {
      config.rpcUrl = argv[i + 1];
      i += 1;
    } else if (arg === "--limit" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1000) {
        throw new Error("--limit must be a number between 1 and 1000");
      }
      config.limit = parsed;
      i += 1;
    } else if (arg === "--keys-file" && argv[i + 1]) {
      config.keysFile = argv[i + 1];
      i += 1;
    } else if (arg === "--key" && argv[i + 1]) {
      config.key = argv[i + 1];
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    }
  }

  return config;
}

function printHelp(): void {
  console.log(`\nSolana Wallet Address + Volume Checker\n\nUsage:\n  npm run dev -- [options]\n\nOptions:\n  --rpc <url>        Solana RPC URL (default: mainnet-beta public RPC)\n  --limit <n>        Max signatures to inspect per wallet (1-1000, default: 100)\n  --key <secret>     Single private key (base58 or JSON array)\n  --keys-file <path> File with one private key per line\n  -h, --help         Show this help\n\nInput alternatives:\n  1) Set SOL_PRIVATE_KEYS with keys separated by newlines or semicolons\n  2) Provide --key or --keys-file\n  3) If none provided, you will be prompted in terminal\n`);
}

async function getSecretsFromInput(config: Config): Promise<string[]> {
  if (config.key) {
    return [config.key];
  }

  if (config.keysFile) {
    const file = await readFile(config.keysFile, "utf8");
    return file
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
  }

  const envKeys = process.env.SOL_PRIVATE_KEYS;
  if (envKeys) {
    return envKeys
      .split(/\n|;/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  const rl = createInterface({ input, output });
  try {
    const secret = await rl.question("Paste one private key: ");
    return [secret.trim()];
  } finally {
    rl.close();
  }
}

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  const secrets = await getSecretsFromInput(config);

  if (secrets.length === 0) {
    throw new Error("No private keys provided");
  }

  const connection = createConnection(config.rpcUrl);
  const results = await runWalletChecks(connection, secrets, config.limit);
  const outputs = results.map((result) => {
    if (result.error) {
      return `Failed to parse/process key: ${result.error}`;
    }
    if (!result.stats) {
      return "Failed to parse/process key: unknown error";
    }
    return formatStatRow(result.stats);
  });

  console.log("\n=== Solana Wallet Report ===\n");
  console.log(outputs.join("\n\n"));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Error: ${message}`);
  process.exit(1);
});
