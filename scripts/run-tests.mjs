import { spawnSync } from "node:child_process";

const env = { ...process.env };
delete env.PROVIDERS_ENV_PATH;

const extra = process.argv.slice(2);
const targets = extra.length > 0 ? extra : ["server/*.test.ts", "src/*.test.ts"];

const result = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", ...targets],
  { stdio: "inherit", env }
);

process.exit(result.status ?? 1);
