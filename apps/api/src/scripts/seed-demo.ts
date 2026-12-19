/**
 * Demo data for manual testing: an operator, five stops on a Bhopal-Indore-Mumbai corridor,
 * one route, one bus and one trip tomorrow night. Idempotent: running it twice adds nothing.
 *
 *   pnpm seed:demo        (needs the same env vars as the API; see .env.example)
 *
 * Login afterwards with  operator@demo.busflow.dev / demo-operator-pass
 */
import { createLogger } from "@busflow/observability";
import { loadConfig } from "../config";
import { connectMongo, disconnectMongo } from "../db/connect";
import { BusModel, RouteModel, StopModel, UserModel, stopKey } from "../db/models";
import { AuthService } from "../modules/auth/auth.service";
import { generateSeats } from "../modules/buses/buses.routes";
import { TripsService } from "../modules/trips/trips.service";
import type { AuthUser } from "../middleware/auth";

async function main() {
  const config = loadConfig();
  const log = createLogger({ service: "seed", level: config.LOG_LEVEL });
  await connectMongo(config.MONGO_URL);
  const auth = new AuthService(config);
  const trips = new TripsService(log);

  const email = "operator@demo.busflow.dev";
  const operator =
    (await UserModel.findOne({ email })) ??
    (await auth.createUser({ email, password: "demo-operator-pass", name: "Demo Operator", role: "operator", companyName: "Demo Travels" }));
  const operatorId = operator._id;

  const stopSpecs = [
    { name: "ISBT", city: "Bhopal" },
    { name: "Sehore Bypass", city: "Sehore" },
    { name: "Dewas Naka", city: "Dewas" },
    { name: "Vijay Nagar", city: "Indore" },
    { name: "Borivali", city: "Mumbai" },
  ];
  const stops = [];
  for (const s of stopSpecs) {
    const key = stopKey(s.city, s.name);
    stops.push((await StopModel.findOne({ key })) ?? (await StopModel.create({ ...s, key })));
  }

  const routeName = "Bhopal - Mumbai (demo)";
  const minutes = [0, 60, 150, 210, 840];
  const km = [0, 40, 120, 190, 780];
  const route =
    (await RouteModel.findOne({ operatorId, name: routeName })) ??
    (await RouteModel.create({
      operatorId,
      name: routeName,
      stops: stops.map((st, i) => ({ stopId: st._id, index: i, distanceKm: km[i]!, minutesFromStart: minutes[i]! })),
    }));

  const bus =
    (await BusModel.findOne({ regNo: "MP04DEMO0001" })) ??
    (await BusModel.create({ operatorId, regNo: "MP04DEMO0001", name: "Demo Sleeper", rows: 10, cols: 4, seatCount: 40, seats: generateSeats(10, 4) }));

  const user: AuthUser = { id: operator.id as string, role: "operator" };
  const departureAt = new Date();
  departureAt.setDate(departureAt.getDate() + 1);
  departureAt.setUTCHours(15, 30, 0, 0); // 21:00 IST
  try {
    const trip = await trips.createTrip(user, {
      routeId: route.id as string,
      busId: bus.id as string,
      departureAt,
      segmentPrices: [100, 250, 150, 1200],
    });
    log.info({ tripId: trip.id }, "demo trip created");
  } catch (err) {
    log.info({ reason: err instanceof Error ? err.message : String(err) }, "demo trip not created (probably exists already)");
  }
  log.info({ email }, "demo seed complete (password: demo-operator-pass)");
  await disconnectMongo();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
