import { expect, test } from "@playwright/test";
import { createTrip, registerUser, signedInContext } from "./helpers";

test("a passenger searches, picks a seat, holds it, pays and sees the ticket", async ({ browser }) => {
  const f = await createTrip();
  const me = await registerUser("flow");
  const ctx = await signedInContext(browser, me.tokens);
  const page = await ctx.newPage();

  await page.goto("/");
  await page.getByLabel("From", { exact: true }).selectOption({ label: f.fromLabel });
  await page.getByLabel("To", { exact: true }).selectOption({ label: f.toLabel });
  // the fixture trip departs tomorrow (IST); the form defaults to today
  await page.getByLabel("Date").fill(new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date(Date.now() + 86_400_000)));
  await page.getByRole("button", { name: "Search buses" }).click();
  const result = page.getByTestId("result").filter({ hasText: "E2E Travels" });
  await expect(result).toBeVisible();
  await expect(result).toContainText(`${f.seats} seats left`);
  await result.getByRole("link", { name: "Select seats" }).click();

  await expect(page.getByTestId("live-status")).toContainText("Live");
  await page.locator('[data-seat="1A"]').click();
  await expect(page.getByTestId("selection")).toContainText("1A");
  await page.getByRole("button", { name: /Hold 1 seat/ }).click();

  const timer = page.getByTestId("hold-timer");
  await expect(timer).toBeVisible();
  await expect(timer).toHaveText(/^[3-5]:\d\d$/); // a ~5 minute hold, counting down
  await page.getByRole("button", { name: /^Pay / }).click();

  await expect(page.getByTestId("ticket")).toContainText("Booking confirmed");
  await expect(page.getByTestId("ticket")).toContainText("1A");

  await page.getByRole("link", { name: "My bookings" }).click();
  await expect(page.getByTestId("booking").first()).toHaveAttribute("data-state", "CONFIRMED");
  // The worker turned the confirmation event into a notification.
  await page.getByRole("link", { name: /Alerts/ }).click();
  await expect(page.getByTestId("notice").first()).toContainText("Booking confirmed", { timeout: 20_000 }); // outbox relay + job + the page's 5 s poll
  await ctx.close();
});

test("releasing a hold puts the seat back; refreshing during a hold keeps the booking recoverable", async ({ browser }) => {
  const f = await createTrip();
  const me = await registerUser("release");
  const ctx = await signedInContext(browser, me.tokens);
  const page = await ctx.newPage();
  page.on("dialog", (d) => void d.accept()); // the "Release these seats?" confirm
  await page.goto(`/trips/${f.tripId}?from=${f.from}&to=${f.to}`);
  await page.locator('[data-seat="2B"]').click();
  await page.getByRole("button", { name: /Hold 1 seat/ }).click();
  await expect(page.getByTestId("hold-panel")).toBeVisible();
  await expect(page.getByTestId("seat-summary")).toContainText("1 held");

  // A reload loses screen state, but the hold lives on the server and shows in My bookings with a Continue link.
  await page.goto("/bookings");
  const booking = page.getByTestId("booking").first();
  await expect(booking).toHaveAttribute("data-state", "HELD");
  await booking.getByRole("button", { name: "Cancel" }).click(); // confirm() dialog
  await expect(booking).toHaveAttribute("data-state", "CANCELLED");
  await page.goto(`/trips/${f.tripId}?from=${f.from}&to=${f.to}`);
  await expect(page.getByTestId("seat-summary")).toContainText(`${f.seats} free`);
  await ctx.close();
});
