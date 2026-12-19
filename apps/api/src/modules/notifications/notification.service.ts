import type { Logger } from "@busflow/observability";
import type { Types } from "mongoose";
import { NotificationModel, UserModel } from "../../db/models";
import { notFound } from "../../errors";
import type { AuthUser } from "../../middleware/auth";
import { toObjectId } from "../../utils/http";

export interface NotificationInput {
  /** Idempotency key: the same logical notification is created at most once, however often its event is delivered. */
  key: string;
  type: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

/** Rupees with two decimals from paise (integer money everywhere else; formatting only here). */
export const rupees = (paise: number) => `₹${(paise / 100).toFixed(2)}`;

/**
 * In-app notifications, plus an EMAIL STUB: instead of sending mail it logs what would be sent and
 * stamps `emailedAt`. A real provider (SES, SendGrid) would replace `sendEmail` only.
 */
export class NotificationService {
  constructor(private readonly log: Logger) {}

  /** Returns true if created now, false if this key already existed (a repeated delivery). */
  async notify(userId: Types.ObjectId | string, n: NotificationInput): Promise<boolean> {
    let doc;
    try {
      doc = await NotificationModel.create({ userId, ...n, data: n.data ?? {} });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return false;
      throw err;
    }
    await this.sendEmail(userId, n.title, n.body).then(
      () => NotificationModel.updateOne({ _id: doc._id }, { $set: { emailedAt: new Date() } }),
      (err: Error) => this.log.warn({ err: err.message }, "email stub failed"),
    );
    return true;
  }

  private async sendEmail(userId: Types.ObjectId | string, subject: string, body: string): Promise<void> {
    const user = await UserModel.findById(userId, "email").lean();
    if (!user) return;
    this.log.info({ to: user.email, subject, body }, "email (stub): not actually sent");
  }

  async list(user: AuthUser, q: { page: number; limit: number; unreadOnly: boolean }) {
    const filter: Record<string, unknown> = { userId: toObjectId(user.id) };
    if (q.unreadOnly) filter.readAt = { $exists: false };
    const [items, total, unread] = await Promise.all([
      NotificationModel.find(filter)
        .sort({ createdAt: -1 })
        .skip((q.page - 1) * q.limit)
        .limit(q.limit)
        .lean(),
      NotificationModel.countDocuments(filter),
      NotificationModel.countDocuments({ userId: toObjectId(user.id), readAt: { $exists: false } }),
    ]);
    return { items, total, unread };
  }

  async markRead(user: AuthUser, id: string): Promise<void> {
    const res = await NotificationModel.updateOne(
      { _id: toObjectId(id, "notification id"), userId: toObjectId(user.id), readAt: { $exists: false } },
      { $set: { readAt: new Date() } },
    );
    if (res.matchedCount === 0) {
      // already read is fine; someone else's or missing is a 404
      const exists = await NotificationModel.exists({ _id: toObjectId(id, "notification id"), userId: toObjectId(user.id) });
      if (!exists) throw notFound("Notification");
    }
  }

  async markAllRead(user: AuthUser): Promise<number> {
    const res = await NotificationModel.updateMany({ userId: toObjectId(user.id), readAt: { $exists: false } }, { $set: { readAt: new Date() } });
    return res.modifiedCount;
  }
}

export const serializeNotification = (n: {
  _id: unknown;
  type: string;
  title: string;
  body: string;
  data?: unknown;
  readAt?: Date | null;
  createdAt: Date;
}) => ({
  id: String(n._id),
  type: n.type,
  title: n.title,
  body: n.body,
  data: n.data ?? {},
  readAt: n.readAt ? n.readAt.toISOString() : null,
  createdAt: n.createdAt.toISOString(),
});
