import { Types } from "mongoose";
import { objectIdSchema } from "@busflow/shared";
import { badRequest } from "../errors";

/** Validate a path/query id and convert it to an ObjectId. Throws a 400 (never a CastError 500). */
export function toObjectId(value: unknown, label = "id"): Types.ObjectId {
  const parsed = objectIdSchema.safeParse(value);
  if (!parsed.success) throw badRequest(`${label} must be a valid id`);
  return new Types.ObjectId(parsed.data);
}

export interface Page<T> {
  items: T[];
  page: number;
  limit: number;
  total: number;
}

export function pageOf<T>(items: T[], total: number, page: number, limit: number): Page<T> {
  return { items, page, limit, total };
}

/** Escape user text before putting it into a RegExp (prevents regex injection / ReDoS patterns). */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
