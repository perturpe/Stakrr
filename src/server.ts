import express from "express";
import { createConnection, runWalletChecks } from "./wallet.js";

const app = express();
const port = Number(process.env.PORT ?? 3000);

app.use(express.json({ limit: "1mb" }));
app.use(express.static("public"));

app.post("/api/check", async (req, res) => {
  const rpcUrl = typeof req.body?.rpcUrl === "string" && req.body.rpcUrl.trim().length > 0
    ? req.body.rpcUrl.trim()
    : process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com";

  const limitRaw = Number(req.body?.limit ?? 100);
  if (!Number.isFinite(limitRaw) || limitRaw < 1 || limitRaw > 1000) {
    res.status(400).json({ error: "limit must be between 1 and 1000" });
    return;
  }

  const rawKeys = typeof req.body?.keys === "string" ? req.body.keys : "";
  const secrets: string[] = rawKeys
    .split(/\r?\n|;/)
    .map((line: string) => line.trim())
    .filter((line: string) => line.length > 0);

  if (secrets.length === 0) {
    res.status(400).json({ error: "No private keys provided" });
    return;
  }

  try {
    const connection = createConnection(rpcUrl);
    const results = await runWalletChecks(connection, secrets, limitRaw);
    res.json({
      count: results.length,
      results: results.map((result, index) => ({
        index,
        ...result,
      })),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    res.status(500).json({ error: message });
  }
});

app.listen(port, () => {
  console.log(`Wallet UI running at http://localhost:${port}`);
});
