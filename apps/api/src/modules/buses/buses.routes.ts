import { Router } from "express";
import { createBusSchema, ERROR_CODES, listBusesQuerySchema, updateBusSchema } from "@busflow/shared";
import { currentUser, requireAuth, requireRole } from "../../middleware/auth";
import { BusModel, TripModel } from "../../db/models";
import { conflict, notFound } from "../../errors";
import { pageOf, toObjectId } from "../../utils/http";
import { assertOwner, ownerFilter, resolveOperatorId } from "../ownership";

interface BusLean {
  _id: unknown;
  operatorId: unknown;
  regNo: string;
  name?: string | null;
  rows: number;
  cols: number;
  seatCount: number;
  seats: { seatIndex: number; label: string; row: number; col: number }[];
}

const serializeBus = (b: BusLean) => ({
  id: String(b._id),
  operatorId: String(b.operatorId),
  regNo: b.regNo,
  ...(b.name ? { name: b.name } : {}),
  rows: b.rows,
  cols: b.cols,
  seatCount: b.seatCount,
  seats: b.seats.map((s) => ({ seatIndex: s.seatIndex, label: s.label, row: s.row, col: s.col })),
});

/**
 * Generate a rectangular seat layout. seatIndex is row-major (0..rows*cols-1) and is the seat's
 * permanent identity: inventory and holds are keyed by it. Labels are "1A", "1B", ...
 */
export function generateSeats(rows: number, cols: number) {
  const seats: { seatIndex: number; label: string; row: number; col: number }[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      seats.push({ seatIndex: row * cols + col, label: `${row + 1}${String.fromCharCode(65 + col)}`, row, col });
    }
  }
  return seats;
}

export function busesRoutes(jwtSecret: string): Router {
  const r = Router();
  r.use("/buses", requireAuth(jwtSecret), requireRole("operator", "admin"));

  r.post("/buses", async (req, res) => {
    const user = currentUser(req);
    const input = createBusSchema.parse(req.body);
    const operatorId = await resolveOperatorId(user, input.operatorId);
    if (await BusModel.exists({ regNo: input.regNo })) throw conflict(ERROR_CODES.CONFLICT, "A bus with this registration number already exists");
    const seats = generateSeats(input.rows, input.cols);
    const bus = await BusModel.create({
      operatorId,
      regNo: input.regNo,
      ...(input.name ? { name: input.name } : {}),
      rows: input.rows,
      cols: input.cols,
      seatCount: seats.length,
      seats,
    });
    res.status(201).json({ bus: serializeBus(bus.toObject()) });
  });

  r.get("/buses", async (req, res) => {
    const user = currentUser(req);
    const { page, limit, operatorId } = listBusesQuerySchema.parse(req.query);
    const filter = ownerFilter(user, operatorId);
    const [items, total] = await Promise.all([
      BusModel.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      BusModel.countDocuments(filter),
    ]);
    res.json(pageOf(items.map(serializeBus), total, page, limit));
  });

  r.get("/buses/:id", async (req, res) => {
    const bus = await BusModel.findById(toObjectId(req.params.id)).lean();
    if (!bus) throw notFound("Bus");
    assertOwner(currentUser(req), bus.operatorId, "Bus");
    res.json({ bus: serializeBus(bus) });
  });

  // Only cosmetic fields are editable: the seat layout is frozen because seatIndex values
  // identify seats in trips' inventory.
  r.patch("/buses/:id", async (req, res) => {
    const patch = updateBusSchema.parse(req.body);
    const bus = await BusModel.findById(toObjectId(req.params.id));
    if (!bus) throw notFound("Bus");
    assertOwner(currentUser(req), bus.operatorId, "Bus");
    if (patch.name) bus.name = patch.name;
    await bus.save();
    res.json({ bus: serializeBus(bus.toObject()) });
  });

  r.delete("/buses/:id", async (req, res) => {
    const id = toObjectId(req.params.id);
    const bus = await BusModel.findById(id).lean();
    if (!bus) throw notFound("Bus");
    assertOwner(currentUser(req), bus.operatorId, "Bus");
    if (await TripModel.exists({ busId: id })) throw conflict(ERROR_CODES.BUS_IN_USE, "This bus has trips and cannot be deleted");
    await BusModel.deleteOne({ _id: id });
    res.status(204).end();
  });

  return r;
}
