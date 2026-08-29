import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import { pool, redis, initDb } from "./db";

const app = express();
const port = Number(process.env.PORT || 4000);
const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) return callback(null, true);
      return callback(new Error("Origin not allowed by CORS"));
    },
  })
);
app.use(express.json({ limit: "1mb" }));

const STATUS_VALUES = ["Operational", "Maintenance", "Out of Service"] as const;
const MAINTENANCE_STATUS = ["Scheduled", "Completed", "Cancelled"] as const;
const CALIBRATION_RESULTS = ["Passed", "Failed", "Conditional"] as const;

function text(value: unknown, max = 500): string | null {
  if (value === undefined || value === null) return null;
  const result = String(value).trim();
  return result ? result.slice(0, max) : null;
}

function requiredText(value: unknown, field: string, max = 200): string {
  const result = text(value, max);
  if (!result) throw new Error(`${field} is required`);
  return result;
}

function validDate(value: unknown, field: string, required = false): string | null {
  const result = text(value, 20);
  if (!result) {
    if (required) throw new Error(`${field} is required`);
    return null;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result)) throw new Error(`${field} must be YYYY-MM-DD`);
  const d = new Date(`${result}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== result) throw new Error(`${field} is invalid`);
  return result;
}

function nonNegativeNumber(value: unknown, field: string): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${field} must be a non-negative number`);
  return n;
}

function enumValue<T extends readonly string[]>(value: unknown, allowed: T, field: string, fallback?: T[number]): T[number] {
  const result = String(value ?? fallback ?? "");
  if (!allowed.includes(result)) throw new Error(`${field} must be one of: ${allowed.join(", ")}`);
  return result as T[number];
}

async function cacheDelete(key = "dashboard") {
  if (redis.isReady) {
    try { await redis.del(key); } catch (err) { console.warn("Redis cache invalidation failed:", (err as Error).message); }
  }
}

async function cacheGet(key: string): Promise<string | null> {
  if (!redis.isReady) return null;
  try { return await redis.get(key); } catch (err) { console.warn("Redis read failed:", (err as Error).message); return null; }
}

async function cacheSet(key: string, ttl: number, value: string) {
  if (!redis.isReady) return;
  try { await redis.setEx(key, ttl, value); } catch (err) { console.warn("Redis write failed:", (err as Error).message); }
}

async function audit(action: string, entityType: string, entityId: number | null, details: Record<string, unknown> = {}) {
  await pool.query(
    "INSERT INTO audit_logs(action, entity_type, entity_id, details) VALUES($1,$2,$3,$4)",
    [action, entityType, entityId, JSON.stringify(details)]
  );
}

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, database: "connected", redis: redis.isReady ? "connected" : "unavailable", service: "MediTrack API" });
  } catch {
    res.status(503).json({ ok: false, database: "unavailable", redis: redis.isReady ? "connected" : "unavailable" });
  }
});

app.get("/api/dashboard", async (_req, res, next) => {
  try {
    const cached = await cacheGet("dashboard");
    if (cached) return res.json(JSON.parse(cached));
    const result = await pool.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status='Operational')::int AS operational,
        COUNT(*) FILTER (WHERE status='Maintenance')::int AS maintenance,
        COUNT(*) FILTER (WHERE status='Out of Service')::int AS out_of_service,
        COUNT(*) FILTER (WHERE next_maintenance < CURRENT_DATE)::int AS overdue_maintenance,
        COUNT(*) FILTER (WHERE next_calibration < CURRENT_DATE)::int AS overdue_calibration,
        COUNT(*) FILTER (WHERE warranty_expiry BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '30 days')::int AS warranty_expiring
      FROM equipment
    `);
    const data = result.rows[0];
    await cacheSet("dashboard", 30, JSON.stringify(data));
    res.json(data);
  } catch (err) { next(err); }
});

app.get("/api/equipment", async (req, res, next) => {
  try {
    const search = text(req.query.search, 100) || "";
    const status = text(req.query.status, 30) || "";
    if (status && !STATUS_VALUES.includes(status as typeof STATUS_VALUES[number])) return res.status(400).json({ message: "Invalid status filter" });
    const params: unknown[] = [];
    const where: string[] = [];
    if (search) {
      params.push(`%${search}%`);
      where.push(`(asset_tag ILIKE $${params.length} OR name ILIKE $${params.length} OR department ILIKE $${params.length})`);
    }
    if (status) { params.push(status); where.push(`status = $${params.length}`); }
    const sql = `SELECT * FROM equipment ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC`;
    res.json((await pool.query(sql, params)).rows);
  } catch (err) { next(err); }
});

function equipmentPayload(body: Record<string, unknown>) {
  const status = enumValue(body.status, STATUS_VALUES, "status", "Operational");
  return [
    requiredText(body.asset_tag, "asset_tag", 50), requiredText(body.name, "name", 120), requiredText(body.category, "category", 80),
    text(body.manufacturer, 100), text(body.model, 100), text(body.serial_number, 100), text(body.department, 100), text(body.location, 120), status,
    validDate(body.purchase_date, "purchase_date"), validDate(body.warranty_expiry, "warranty_expiry"), validDate(body.last_maintenance, "last_maintenance"),
    validDate(body.next_maintenance, "next_maintenance"), validDate(body.last_calibration, "last_calibration"), validDate(body.next_calibration, "next_calibration"),
    nonNegativeNumber(body.utilization_hours, "utilization_hours"),
  ];
}

app.post("/api/equipment", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const p = equipmentPayload(req.body);
    await client.query("BEGIN");
    const q = await client.query(`INSERT INTO equipment
      (asset_tag,name,category,manufacturer,model,serial_number,department,location,status,purchase_date,warranty_expiry,last_maintenance,next_maintenance,last_calibration,next_calibration,utilization_hours)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`, p);
    await client.query("COMMIT");
    await audit("CREATE", "equipment", q.rows[0].id, { asset_tag: q.rows[0].asset_tag });
    await cacheDelete();
    res.status(201).json(q.rows[0]);
  } catch (err: unknown) {
    await client.query("ROLLBACK").catch(() => undefined);
    const pgError = err as { code?: string };
    if (pgError.code === "23505") return res.status(409).json({ message: "Asset tag already exists" });
    if (err instanceof Error) return res.status(400).json({ message: err.message });
    next(err);
  } finally { client.release(); }
});

app.put("/api/equipment/:id", async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid equipment id" });
    const d = req.body;
    const status = enumValue(d.status, STATUS_VALUES, "status");
    const q = await pool.query(`UPDATE equipment SET name=$1,category=$2,manufacturer=$3,model=$4,serial_number=$5,department=$6,location=$7,status=$8,
      purchase_date=$9,warranty_expiry=$10,last_maintenance=$11,next_maintenance=$12,last_calibration=$13,next_calibration=$14,utilization_hours=$15,updated_at=NOW()
      WHERE id=$16 RETURNING *`, [requiredText(d.name,"name",120),requiredText(d.category,"category",80),text(d.manufacturer,100),text(d.model,100),text(d.serial_number,100),text(d.department,100),text(d.location,120),status,
      validDate(d.purchase_date,"purchase_date"),validDate(d.warranty_expiry,"warranty_expiry"),validDate(d.last_maintenance,"last_maintenance"),validDate(d.next_maintenance,"next_maintenance"),validDate(d.last_calibration,"last_calibration"),validDate(d.next_calibration,"next_calibration"),nonNegativeNumber(d.utilization_hours,"utilization_hours"),id]);
    if (!q.rowCount) return res.status(404).json({ message: "Equipment not found" });
    await audit("UPDATE", "equipment", id, { asset_tag: q.rows[0].asset_tag });
    await cacheDelete();
    res.json(q.rows[0]);
  } catch (err) { if (err instanceof Error) return res.status(400).json({ message: err.message }); next(err); }
});

app.delete("/api/equipment/:id", async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "Invalid equipment id" });
    const q = await pool.query("DELETE FROM equipment WHERE id=$1 RETURNING id,asset_tag", [id]);
    if (!q.rowCount) return res.status(404).json({ message: "Equipment not found" });
    await audit("DELETE", "equipment", id, { asset_tag: q.rows[0].asset_tag });
    await cacheDelete();
    res.status(204).send();
  } catch (err) { next(err); }
});

app.get("/api/maintenance", async (_req, res, next) => {
  try { res.json((await pool.query(`SELECT m.*,e.asset_tag,e.name AS equipment_name FROM maintenance m JOIN equipment e ON e.id=m.equipment_id ORDER BY m.scheduled_date DESC,m.id DESC`)).rows); }
  catch (err) { next(err); }
});

app.post("/api/maintenance", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const d = req.body; const equipmentId = Number(d.equipment_id);
    if (!Number.isInteger(equipmentId) || equipmentId <= 0) throw new Error("equipment_id is invalid");
    const scheduled = validDate(d.scheduled_date, "scheduled_date", true)!;
    const completed = validDate(d.completed_date, "completed_date");
    const status = enumValue(d.status, MAINTENANCE_STATUS, "status", "Scheduled");
    if (status === "Completed" && !completed) throw new Error("completed_date is required when status is Completed");
    await client.query("BEGIN");
    const q = await client.query(`INSERT INTO maintenance(equipment_id,maintenance_type,scheduled_date,completed_date,technician,notes,status)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [equipmentId,requiredText(d.maintenance_type,"maintenance_type",50),scheduled,completed,text(d.technician,120),text(d.notes,2000),status]);
    if (status === "Completed") await client.query("UPDATE equipment SET last_maintenance=$1,next_maintenance=NULL,status=CASE WHEN status='Maintenance' THEN 'Operational' ELSE status END,updated_at=NOW() WHERE id=$2", [completed, equipmentId]);
    else await client.query("UPDATE equipment SET next_maintenance=$1,updated_at=NOW() WHERE id=$2", [scheduled, equipmentId]);
    await client.query("COMMIT");
    await audit("CREATE", "maintenance", q.rows[0].id, { equipment_id: equipmentId, status }); await cacheDelete();
    res.status(201).json(q.rows[0]);
  } catch (err) { await client.query("ROLLBACK").catch(() => undefined); if (err instanceof Error) return res.status(400).json({ message: err.message }); next(err); }
  finally { client.release(); }
});

app.get("/api/calibration", async (_req, res, next) => {
  try { res.json((await pool.query(`SELECT c.*,e.asset_tag,e.name AS equipment_name FROM calibration c JOIN equipment e ON e.id=c.equipment_id ORDER BY c.next_due_date ASC,c.id DESC`)).rows); }
  catch (err) { next(err); }
});

app.post("/api/calibration", async (req, res, next) => {
  const client = await pool.connect();
  try {
    const d = req.body; const equipmentId = Number(d.equipment_id);
    if (!Number.isInteger(equipmentId) || equipmentId <= 0) throw new Error("equipment_id is invalid");
    const calibrationDate = validDate(d.calibration_date, "calibration_date", true)!; const nextDue = validDate(d.next_due_date, "next_due_date", true)!;
    if (nextDue < calibrationDate) throw new Error("next_due_date cannot be before calibration_date");
    const result = enumValue(d.result, CALIBRATION_RESULTS, "result", "Passed");
    await client.query("BEGIN");
    const q = await client.query(`INSERT INTO calibration(equipment_id,calibration_date,next_due_date,technician,certificate_no,result,notes)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [equipmentId,calibrationDate,nextDue,text(d.technician,120),text(d.certificate_no,100),result,text(d.notes,2000)]);
    await client.query("UPDATE equipment SET last_calibration=$1,next_calibration=$2,updated_at=NOW() WHERE id=$3", [calibrationDate,nextDue,equipmentId]);
    await client.query("COMMIT");
    await audit("CREATE", "calibration", q.rows[0].id, { equipment_id: equipmentId, result }); await cacheDelete();
    res.status(201).json(q.rows[0]);
  } catch (err) { await client.query("ROLLBACK").catch(() => undefined); if (err instanceof Error) return res.status(400).json({ message: err.message }); next(err); }
  finally { client.release(); }
});

app.get("/api/services", async (_req, res, next) => {
  try { res.json((await pool.query(`SELECT s.*,e.asset_tag,e.name AS equipment_name FROM service_history s JOIN equipment e ON e.id=s.equipment_id ORDER BY s.service_date DESC,s.id DESC`)).rows); }
  catch (err) { next(err); }
});

app.post("/api/services", async (req, res, next) => {
  try {
    const d = req.body; const equipmentId = Number(d.equipment_id);
    if (!Number.isInteger(equipmentId) || equipmentId <= 0) throw new Error("equipment_id is invalid");
    const serviceDate = validDate(d.service_date, "service_date", true)!;
    const q = await pool.query(`INSERT INTO service_history(equipment_id,service_date,issue,action_taken,technician,downtime_hours,cost)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [equipmentId,serviceDate,requiredText(d.issue,"issue",200),text(d.action_taken,4000),text(d.technician,120),nonNegativeNumber(d.downtime_hours,"downtime_hours"),nonNegativeNumber(d.cost,"cost")]);
    await audit("CREATE", "service_history", q.rows[0].id, { equipment_id: equipmentId });
    await cacheDelete();
    res.status(201).json(q.rows[0]);
  } catch (err) { if (err instanceof Error) return res.status(400).json({ message: err.message }); next(err); }
});

app.get("/api/warranties", async (_req, res, next) => {
  try { res.json((await pool.query(`SELECT id,asset_tag,name,manufacturer,warranty_expiry,CASE WHEN warranty_expiry < CURRENT_DATE THEN 'Expired' WHEN warranty_expiry <= CURRENT_DATE + INTERVAL '30 days' THEN 'Expiring Soon' ELSE 'Active' END AS warranty_status FROM equipment ORDER BY warranty_expiry ASC NULLS LAST`)).rows); }
  catch (err) { next(err); }
});

app.get("/api/audit-logs", async (req, res, next) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit || 50), 1), 200);
    res.json((await pool.query("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT $1", [limit])).rows);
  } catch (err) { next(err); }
});

app.use((_req, res) => res.status(404).json({ message: "Route not found" }));
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error(err);
  if (!res.headersSent) res.status(500).json({ message: "Internal server error" });
});

async function start() {
  await initDb();
  try {
    if (!redis.isOpen) await redis.connect();
    console.log("Redis connected");
  } catch {
    console.warn("Redis unavailable; application will run without cache");
  }

  const server = app.listen(port, () => console.log(`MediTrack API running on port ${port}`));

  const shutdown = async (signal: string) => {
    console.log(`${signal} received, shutting down...`);
    server.close(async () => {
      try { if (redis.isOpen) await redis.quit(); } catch {}
      await pool.end();
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

start().catch((err) => { console.error("Startup failed:", err); process.exit(1); });
