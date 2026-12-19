import { execFileSync } from "node:child_process";
import { E2E } from "../playwright.config";

/** Drop this run's database so repeated runs do not pile up data. Best effort. */
export default function teardown(): void {
  try {
    execFileSync(
      process.execPath,
      ["-e", `const m=require("mongoose");m.connect(process.argv[1]).then(async()=>{await m.connection.dropDatabase();process.exit(0)}).catch(()=>process.exit(0))`, `mongodb://127.0.0.1:27017/${E2E.dbName}?replicaSet=rs0`],
      { cwd: new URL("../../api", import.meta.url).pathname, stdio: "ignore", timeout: 15_000 },
    );
  } catch {
    /* ignore */
  }
}
