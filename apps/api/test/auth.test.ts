import { afterAll, beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { bearer, setup, type TestContext } from "./helpers";
import { RefreshTokenModel } from "../src/db/models";

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(async () => {
  await ctx.close();
});

const creds = (email: string) => ({ email, password: "correct-horse-battery", name: "Alice" });

describe("registration", () => {
  it("creates a passenger and returns tokens without exposing the password hash", async () => {
    const res = await ctx.api().post("/api/v1/auth/register").send(creds("alice@example.com"));
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ email: "alice@example.com", role: "passenger" });
    expect(res.body.accessToken).toBeTruthy();
    expect(res.body.refreshToken).toBeTruthy();
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|\$2[aby]\$/);
  });

  it("normalizes email case and rejects duplicates (409)", async () => {
    await ctx.api().post("/api/v1/auth/register").send(creds("bob@example.com")).expect(201);
    const dup = await ctx.api().post("/api/v1/auth/register").send(creds("BOB@Example.com"));
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("EMAIL_TAKEN");
  });

  it("ignores a client-supplied role: public sign-up can only create passengers", async () => {
    const res = await ctx.api().post("/api/v1/auth/register").send({ ...creds("mallory@example.com"), role: "admin" });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe("passenger");
  });

  it("validates input with field-level details", async () => {
    const res = await ctx.api().post("/api/v1/auth/register").send({ email: "not-an-email", password: "short", name: "" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    const paths = res.body.error.details.map((d: { path: string }) => d.path);
    expect(paths).toEqual(expect.arrayContaining(["email", "password", "name"]));
  });
});

describe("login", () => {
  it("logs in with correct credentials", async () => {
    await ctx.api().post("/api/v1/auth/register").send(creds("carol@example.com"));
    const res = await ctx.api().post("/api/v1/auth/login").send({ email: "carol@example.com", password: "correct-horse-battery" });
    expect(res.status).toBe(200);
    expect(res.body.expiresIn).toBe(900);
  });

  it("gives the same answer for a wrong password and an unknown email (no user enumeration)", async () => {
    await ctx.api().post("/api/v1/auth/register").send(creds("dave@example.com"));
    const wrongPassword = await ctx.api().post("/api/v1/auth/login").send({ email: "dave@example.com", password: "nope-nope-nope" });
    const unknownEmail = await ctx.api().post("/api/v1/auth/login").send({ email: "ghost@example.com", password: "nope-nope-nope" });
    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.body.error.code).toBe("INVALID_CREDENTIALS");
    expect(unknownEmail.body.error).toMatchObject({ code: "INVALID_CREDENTIALS", message: wrongPassword.body.error.message });
  });
});

describe("access tokens", () => {
  it("rejects missing, malformed, expired, wrongly-signed and alg=none tokens", async () => {
    const user = await ctx.loginAs("passenger");
    await ctx.api().get("/api/v1/auth/me").set(bearer(user)).expect(200);

    await ctx.api().get("/api/v1/auth/me").expect(401);
    await ctx.api().get("/api/v1/auth/me").set("Authorization", "Bearer garbage").expect(401);

    const expired = jwt.sign({ role: "passenger" }, ctx.config.JWT_ACCESS_SECRET, { subject: user.id, expiresIn: -10 });
    const expiredRes = await ctx.api().get("/api/v1/auth/me").set("Authorization", `Bearer ${expired}`);
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.body.error.code).toBe("TOKEN_EXPIRED");

    const wrongKey = jwt.sign({ role: "admin" }, "some-other-secret-some-other-secret-1", { subject: user.id });
    await ctx.api().get("/api/v1/auth/me").set("Authorization", `Bearer ${wrongKey}`).expect(401);

    // Classic JWT attack: unsigned token claiming to be an admin.
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const none = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: user.id, role: "admin" })}.`;
    await ctx.api().get("/api/v1/auth/me").set("Authorization", `Bearer ${none}`).expect(401);
  });
});

describe("refresh tokens", () => {
  it("rotates: each refresh returns a new pair and the old token stops working", async () => {
    const u = await ctx.loginAs("passenger");
    const first = await ctx.api().post("/api/v1/auth/refresh").send({ refreshToken: u.refreshToken });
    expect(first.status).toBe(200);
    expect(first.body.refreshToken).not.toBe(u.refreshToken);
    await ctx.api().get("/api/v1/auth/me").set("Authorization", `Bearer ${first.body.accessToken}`).expect(200);
  });

  it("detects reuse of a rotated token and revokes the whole session family", async () => {
    const u = await ctx.loginAs("passenger");
    const rotated = await ctx.api().post("/api/v1/auth/refresh").send({ refreshToken: u.refreshToken });
    expect(rotated.status).toBe(200);

    // Attacker (or buggy client) replays the old token.
    const replay = await ctx.api().post("/api/v1/auth/refresh").send({ refreshToken: u.refreshToken });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe("REFRESH_TOKEN_INVALID");

    // The legitimate newer token is now revoked too.
    const afterReplay = await ctx.api().post("/api/v1/auth/refresh").send({ refreshToken: rotated.body.refreshToken });
    expect(afterReplay.status).toBe(401);
  });

  // Needs a database whose filtered updateOne is atomic per document (real MongoDB is; the
  // FerretDB server used for local sandbox runs is not, see docs/testing.md). CI sets this flag.
  it.runIf(process.env.TEST_MONGO_ATOMIC === "1")("lets exactly one of many concurrent refreshes with the same token succeed", async () => {
    const u = await ctx.loginAs("passenger");
    const results = await Promise.all(
      Array.from({ length: 10 }, () => ctx.api().post("/api/v1/auth/refresh").send({ refreshToken: u.refreshToken })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 401)).toHaveLength(9);
  });

  it("rejects expired and unknown refresh tokens", async () => {
    const u = await ctx.loginAs("passenger");
    await RefreshTokenModel.updateMany({ userId: u.id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await ctx.api().post("/api/v1/auth/refresh").send({ refreshToken: u.refreshToken }).expect(401);
    await ctx.api().post("/api/v1/auth/refresh").send({ refreshToken: "x".repeat(43) }).expect(401);
  });

  it("stores only a hash of the refresh token", async () => {
    const u = await ctx.loginAs("passenger");
    const stored = await RefreshTokenModel.find({ userId: u.id }).lean();
    expect(stored.length).toBeGreaterThan(0);
    for (const rec of stored) expect(rec.tokenHash).not.toBe(u.refreshToken);
  });

  it("logout revokes the session and is idempotent", async () => {
    const u = await ctx.loginAs("passenger");
    await ctx.api().post("/api/v1/auth/logout").send({ refreshToken: u.refreshToken }).expect(204);
    await ctx.api().post("/api/v1/auth/refresh").send({ refreshToken: u.refreshToken }).expect(401);
    await ctx.api().post("/api/v1/auth/logout").send({ refreshToken: u.refreshToken }).expect(204);
    await ctx.api().post("/api/v1/auth/logout").send({ refreshToken: "y".repeat(43) }).expect(204);
  });
});

describe("operator accounts", () => {
  it("only an admin can create operators", async () => {
    const body = { email: "op@example.com", password: "correct-horse-battery", name: "Op", companyName: "Op Travels" };
    const passenger = await ctx.loginAs("passenger");
    const operator = await ctx.loginAs("operator");
    const admin = await ctx.loginAs("admin");

    await ctx.api().post("/api/v1/admin/operators").send(body).expect(401);
    await ctx.api().post("/api/v1/admin/operators").set(bearer(passenger)).send(body).expect(403);
    await ctx.api().post("/api/v1/admin/operators").set(bearer(operator)).send(body).expect(403);
    const created = await ctx.api().post("/api/v1/admin/operators").set(bearer(admin)).send(body);
    expect(created.status).toBe(201);
    expect(created.body.user).toMatchObject({ role: "operator", companyName: "Op Travels" });

    // and the new operator can log in
    await ctx.api().post("/api/v1/auth/login").send({ email: body.email, password: body.password }).expect(200);
  });
});
