import type { Logger } from "@busflow/observability";
import type { Config } from "./config";
import { UserModel } from "./db/models";
import type { AuthService } from "./modules/auth/auth.service";

/** Create the first admin from env vars if no admin exists. Never changes an existing admin. */
export async function ensureBootstrapAdmin(config: Config, auth: AuthService, log: Logger): Promise<void> {
  if (!config.ADMIN_EMAIL || !config.ADMIN_PASSWORD) return;
  if (await UserModel.exists({ role: "admin" })) return;
  await auth.createUser({ email: config.ADMIN_EMAIL.toLowerCase(), password: config.ADMIN_PASSWORD, name: "Administrator", role: "admin" });
  log.info({ email: config.ADMIN_EMAIL }, "bootstrap admin created");
}
