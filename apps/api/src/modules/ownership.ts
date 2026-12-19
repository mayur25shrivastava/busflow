import type { Types } from "mongoose";
import { UserModel } from "../db/models";
import { badRequest, notFound } from "../errors";
import type { AuthUser } from "../middleware/auth";
import { toObjectId } from "../utils/http";

/**
 * Which operator does a create request act for?
 *  - operator: always themselves (naming someone else is a 404-style failure, not a 403, so
 *    the API does not confirm that other operators exist)
 *  - admin: must name an existing operator explicitly
 */
export async function resolveOperatorId(user: AuthUser, requested: string | undefined): Promise<Types.ObjectId> {
  if (user.role === "operator") {
    if (requested && requested !== user.id) throw notFound("Operator");
    return toObjectId(user.id);
  }
  if (!requested) throw badRequest("operatorId is required when acting as admin");
  const operator = await UserModel.exists({ _id: toObjectId(requested, "operatorId"), role: "operator" });
  if (!operator) throw notFound("Operator");
  return toObjectId(requested);
}

/** Operators see only their own resources; admins see all. Returns the Mongo filter fragment. */
export function ownerFilter(user: AuthUser, requestedOperatorId?: string): { operatorId?: Types.ObjectId } {
  if (user.role === "operator") return { operatorId: toObjectId(user.id) };
  return requestedOperatorId ? { operatorId: toObjectId(requestedOperatorId, "operatorId") } : {};
}

/**
 * Throw 404 (not 403) if `user` may not touch a resource owned by `ownerId`: a resource you
 * cannot access should look exactly like one that does not exist.
 */
export function assertOwner(user: AuthUser, ownerId: Types.ObjectId, what: string): void {
  if (user.role === "admin") return;
  if (ownerId.toString() !== user.id) throw notFound(what);
}
