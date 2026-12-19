import { expect, test } from "@playwright/test";
import { apiAs, createTrip, registerUser, signedInContext, tripUrl } from "./helpers";

test("sold-out bus: join the waitlist, get offered the seats when someone cancels, pay and get them", async ({ browser }) => {
  const f = await createTrip({ rows: 1, cols: 2 });
  const holder = await registerUser("holder");
  const waiter = await registerUser("waiter");
  const held = await apiAs(holder.tokens).hold(f, [0, 1]); // sells out the bus

  const ctx = await signedInContext(browser, waiter.tokens);
  const page = await ctx.newPage();
  await page.goto(tripUrl(f));
  await expect(page.getByTestId("seat-summary")).toContainText("0 free");
  await page.getByRole("button", { name: "Join waitlist" }).click();
  await expect(page.getByTestId("waitlist-joined")).toBeVisible();

  await page.goto("/waitlist");
  const entry = page.getByTestId("waitlist-entry").first();
  await expect(entry).toHaveAttribute("data-state", "WAITING");

  await apiAs(holder.tokens).cancel(held.booking.id); // seats free up: promoter offers them
  await expect(entry).toHaveAttribute("data-state", "OFFERED", { timeout: 20_000 });
  await entry.getByRole("link", { name: /^Pay/ }).click();

  await expect(page.getByTestId("hold-panel")).toBeVisible();
  await page.getByRole("button", { name: /^Pay / }).click();
  await expect(page.getByTestId("ticket")).toBeVisible();

  await page.goto("/notifications");
  await expect(page.getByTestId("notice").filter({ hasText: /seats|held for you|offer/i }).first()).toBeVisible();
  await ctx.close();
});
