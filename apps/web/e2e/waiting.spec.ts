import { expect, test } from "@playwright/test";
import { createTrip, registerUser, signedInContext, tripUrl } from "./helpers";

test("hot trip: a passenger is queued by the waiting room and let in automatically when a slot frees", async ({ browser }) => {
  const f = await createTrip({ waitingRoom: { maxActive: 1 } });
  const first = await registerUser("front");
  const second = await registerUser("back");
  // "front" is already inside the room (as if they had been on the page first).
  const join = await fetch(`http://127.0.0.1:4100/api/v1/waiting-room/${f.tripId}`, { method: "POST", headers: { Authorization: `Bearer ${first.tokens.accessToken}` } });
  expect(((await join.json()) as { state: string }).state).toBe("ADMITTED");

  const ctx = await signedInContext(browser, second.tokens);
  const page = await ctx.newPage();
  await page.goto(tripUrl(f));
  await page.locator('[data-seat="1A"]').click();
  await page.getByRole("button", { name: /Hold 1 seat/ }).click();

  await expect(page.getByTestId("waiting-room")).toBeVisible();
  await expect(page.getByTestId("queue-position")).toContainText("#1");

  // The person in front leaves: within one poll the waiting passenger is admitted and the hold is placed for them.
  await fetch(`http://127.0.0.1:4100/api/v1/waiting-room/${f.tripId}`, { method: "DELETE", headers: { Authorization: `Bearer ${first.tokens.accessToken}` } });
  await expect(page.getByTestId("hold-panel")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("hold-timer")).toBeVisible();
  await ctx.close();
});
