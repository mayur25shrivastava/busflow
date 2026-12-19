import { expect, test } from "@playwright/test";
import { apiAs, createTrip, registerUser, signedInContext, tripUrl } from "./helpers";

/**
 * THE Phase 5 "done when": two browsers look at the same trip; one person's actions change what the other sees,
 * live, with no reload.
 */
test("two browsers watch the same seat go available -> held -> booked -> available, live", async ({ browser }) => {
  const f = await createTrip();
  const alice = await registerUser("alice");
  const watcher = await registerUser("watcher");
  const ctxA = await signedInContext(browser, alice.tokens);
  const ctxB = await signedInContext(browser, watcher.tokens);
  const a = await ctxA.newPage();
  const b = await ctxB.newPage();
  await Promise.all([a.goto(tripUrl(f)), b.goto(tripUrl(f))]);
  await Promise.all([expect(a.getByTestId("live-status")).toContainText("Live"), expect(b.getByTestId("live-status")).toContainText("Live")]);

  const seatOnB = b.locator('[data-seat="1A"]');
  await expect(seatOnB).toHaveAttribute("data-state", "free");

  // Alice holds 1A in her browser...
  await a.locator('[data-seat="1A"]').click();
  await a.getByRole("button", { name: /Hold 1 seat/ }).click();
  await expect(a.getByTestId("hold-panel")).toBeVisible();
  // ...and Bob's page changes by itself.
  await expect(seatOnB).toHaveAttribute("data-state", "held");
  await expect(seatOnB).toBeDisabled();
  await expect(b.getByTestId("seat-summary")).toContainText("1 held");

  // Alice pays: held -> booked on Bob's screen.
  await a.getByRole("button", { name: /^Pay / }).click();
  await expect(a.getByTestId("ticket")).toBeVisible();
  await expect(seatOnB).toHaveAttribute("data-state", "booked");
  await expect(b.getByTestId("seat-summary")).toContainText("1 booked");

  // Alice cancels (through the API, as another device would): booked -> free on Bob's screen.
  const booking = (await (await a.request.get(`http://127.0.0.1:4100/api/v1/bookings`, { headers: { Authorization: `Bearer ${alice.tokens.accessToken}` } })).json()) as { items: { id: string }[] };
  await apiAs(alice.tokens).cancel(booking.items[0]!.id);
  await expect(seatOnB).toHaveAttribute("data-state", "free");
  await expect(b.getByTestId("seat-summary")).toContainText(`${f.seats} free`);
  await Promise.all([ctxA.close(), ctxB.close()]);
});

test("when two people try to take the same seat, exactly one wins and the loser is told clearly", async ({ browser }) => {
  const f = await createTrip();
  const [u1, u2] = await Promise.all([registerUser("r1"), registerUser("r2")]);
  const [c1, c2] = await Promise.all([signedInContext(browser, u1.tokens), signedInContext(browser, u2.tokens)]);
  const [p1, p2] = await Promise.all([c1.newPage(), c2.newPage()]);
  await Promise.all([p1.goto(tripUrl(f)), p2.goto(tripUrl(f))]);
  await Promise.all([p1.locator('[data-seat="3D"]').click(), p2.locator('[data-seat="3D"]').click()]);
  // Both click Hold at (almost) the same instant.
  await Promise.all([p1.getByRole("button", { name: /Hold 1 seat/ }).click(), p2.getByRole("button", { name: /Hold 1 seat/ }).click()]);
  const winners = await Promise.all([p1, p2].map((p) => p.getByTestId("hold-panel").isVisible({ timeout: 5000 }).catch(() => false)));
  await expect.poll(async () => (await Promise.all([p1, p2].map((p) => p.getByTestId("hold-panel").isVisible()))).filter(Boolean).length).toBe(1);
  void winners;
  const loser = (await p1.getByTestId("hold-panel").isVisible()) ? p2 : p1;
  await expect(loser.getByRole("alert")).toContainText(/seat|taken|available/i);
  await expect(loser.locator('[data-seat="3D"]')).toHaveAttribute("data-state", "held"); // and the loser's map already shows why
  await Promise.all([c1.close(), c2.close()]);
});
