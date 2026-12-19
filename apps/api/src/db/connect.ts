import mongoose from "mongoose";
import { ALL_MODELS } from "./models";

export async function connectMongo(url: string): Promise<typeof mongoose> {
  // Fail queries immediately if the connection is down instead of buffering them for 10 s.
  mongoose.set("bufferCommands", false);
  const conn = await mongoose.connect(url, { serverSelectionTimeoutMS: 5000 });
  // Build indexes up front so unique constraints are active before the first request is served.
  await Promise.all(ALL_MODELS.map((m) => m.init()));
  return conn;
}

export async function disconnectMongo(): Promise<void> {
  await mongoose.disconnect();
}

/** True if MongoDB answers a ping. Used by the readiness probe. */
export async function pingMongo(): Promise<boolean> {
  try {
    const db = mongoose.connection.db;
    if (!db || mongoose.connection.readyState !== 1) return false;
    await db.admin().ping();
    return true;
  } catch {
    return false;
  }
}
