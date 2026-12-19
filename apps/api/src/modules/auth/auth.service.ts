import { createHash, randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { ERROR_CODES, type Role } from "@busflow/shared";
import type { Config } from "../../config";
import { RefreshTokenModel, UserModel, type UserDoc } from "../../db/models";
import { conflict, notFound, unauthenticated } from "../../errors";

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  companyName?: string;
}

export interface AuthResult {
  accessToken: string;
  refreshToken: string;
  /** Access token lifetime in seconds. */
  expiresIn: number;
  user: PublicUser;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function toPublicUser(u: UserDoc): PublicUser {
  return { id: u.id as string, email: u.email, name: u.name, role: u.role as Role, ...(u.companyName ? { companyName: u.companyName } : {}) };
}

export class AuthService {
  // Hash of a random string, compared against when the email is unknown so that "no such user"
  // and "wrong password" take the same time (prevents user enumeration by response timing).
  private readonly dummyHash: string;

  constructor(private readonly config: Config) {
    this.dummyHash = bcrypt.hashSync(randomUUID(), config.BCRYPT_ROUNDS);
  }

  /** Create a user. Public sign-up only ever produces passengers; operators come from createOperator. */
  async createUser(input: { email: string; password: string; name: string; role: Role; companyName?: string }): Promise<UserDoc> {
    const existing = await UserModel.exists({ email: input.email });
    if (existing) throw conflict(ERROR_CODES.EMAIL_TAKEN, "An account with this email already exists");
    const passwordHash = await bcrypt.hash(input.password, this.config.BCRYPT_ROUNDS);
    // The unique index on email catches a concurrent duplicate; errorHandler maps it to 409.
    return UserModel.create({
      email: input.email,
      passwordHash,
      name: input.name,
      role: input.role,
      ...(input.companyName ? { companyName: input.companyName } : {}),
    });
  }

  async register(input: { email: string; password: string; name: string }): Promise<AuthResult> {
    const user = await this.createUser({ ...input, role: "passenger" });
    return this.issueTokens(user, randomUUID());
  }

  async login(email: string, password: string): Promise<AuthResult> {
    const user = await UserModel.findOne({ email });
    const ok = await bcrypt.compare(password, user?.passwordHash ?? this.dummyHash);
    if (!user || !ok || !user.isActive) {
      throw unauthenticated("Invalid email or password", ERROR_CODES.INVALID_CREDENTIALS);
    }
    return this.issueTokens(user, randomUUID());
  }

  /**
   * Exchange a refresh token for a new access+refresh pair (rotation).
   * Presenting a token that was already rotated means two parties hold it, so we revoke the
   * whole family and make the legitimate user log in again (OAuth 2.0 BCP refresh-token reuse detection).
   */
  async refresh(rawToken: string): Promise<AuthResult> {
    const invalid = () => unauthenticated("Invalid refresh token", ERROR_CODES.REFRESH_TOKEN_INVALID);
    const record = await RefreshTokenModel.findOne({ tokenHash: sha256(rawToken) });
    if (!record) throw invalid();

    if (record.revokedAt || record.replacedByHash) {
      await this.revokeFamily(record.familyId);
      throw invalid();
    }
    if (record.expiresAt.getTime() <= Date.now()) throw invalid();

    const user = await UserModel.findById(record.userId);
    if (!user || !user.isActive) throw invalid();

    // Compare-and-set: only one concurrent refresh can flip this token from "live" to "replaced".
    const next = this.newRefreshToken();
    const claimed = await RefreshTokenModel.updateOne(
      { _id: record._id, replacedByHash: { $exists: false }, revokedAt: { $exists: false } },
      { $set: { replacedByHash: next.hash } },
    );
    if (claimed.modifiedCount !== 1) {
      await this.revokeFamily(record.familyId);
      throw invalid();
    }
    await RefreshTokenModel.create({
      userId: user._id,
      familyId: record.familyId,
      tokenHash: next.hash,
      expiresAt: this.refreshExpiry(),
    });
    return this.buildResult(user, next.raw);
  }

  /** Revoke the session the token belongs to. Idempotent: unknown tokens are ignored. */
  async logout(rawToken: string): Promise<void> {
    const record = await RefreshTokenModel.findOne({ tokenHash: sha256(rawToken) });
    if (record) await this.revokeFamily(record.familyId);
  }

  async me(userId: string): Promise<PublicUser> {
    const user = await UserModel.findById(userId);
    if (!user || !user.isActive) throw notFound("User");
    return toPublicUser(user);
  }

  /* ------------------------------ internals ------------------------------ */

  private async issueTokens(user: UserDoc, familyId: string): Promise<AuthResult> {
    const refresh = this.newRefreshToken();
    await RefreshTokenModel.create({ userId: user._id, familyId, tokenHash: refresh.hash, expiresAt: this.refreshExpiry() });
    return this.buildResult(user, refresh.raw);
  }

  private buildResult(user: UserDoc, refreshToken: string): AuthResult {
    const accessToken = jwt.sign({ role: user.role }, this.config.JWT_ACCESS_SECRET, {
      algorithm: "HS256",
      subject: user.id as string,
      expiresIn: this.config.ACCESS_TOKEN_TTL_SECONDS,
    });
    return { accessToken, refreshToken, expiresIn: this.config.ACCESS_TOKEN_TTL_SECONDS, user: toPublicUser(user) };
  }

  private newRefreshToken() {
    const raw = randomBytes(32).toString("base64url");
    return { raw, hash: sha256(raw) };
  }

  private refreshExpiry(): Date {
    return new Date(Date.now() + this.config.REFRESH_TOKEN_TTL_DAYS * 24 * 3600 * 1000);
  }

  private async revokeFamily(familyId: string): Promise<void> {
    await RefreshTokenModel.updateMany({ familyId, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
  }
}
