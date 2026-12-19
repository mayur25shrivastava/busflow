import type { Config } from "../../config";
import type { PaymentGateway } from "./gateway";
import { HttpGateway } from "./http-gateway";
import { MockGateway } from "./mock-gateway";

/** The one place that turns configuration into a gateway; the API and the worker both call it. */
export function createGateway(config: Pick<Config, "PAYMENT_PROVIDER" | "GATEWAY_URL" | "GATEWAY_TIMEOUT_MS">): PaymentGateway {
  if (config.PAYMENT_PROVIDER === "http") return new HttpGateway(config.GATEWAY_URL, config.GATEWAY_TIMEOUT_MS);
  return new MockGateway();
}
