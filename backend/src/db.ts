import { Pool } from "pg";
import { createClient } from "redis";

export const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL || "postgres://postgres:postgres@localhost:5432/meditrack",
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

export const redis = createClient({
  url: process.env.REDIS_URL || "redis://localhost:6379",
});

redis.on("error", (err) => console.error("Redis error:", err.message));

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS equipment (
      id SERIAL PRIMARY KEY,
      asset_tag VARCHAR(50) UNIQUE NOT NULL,
      name VARCHAR(120) NOT NULL,
      category VARCHAR(80) NOT NULL,
      manufacturer VARCHAR(100),
      model VARCHAR(100),
      serial_number VARCHAR(100),
      department VARCHAR(100),
      location VARCHAR(120),
      status VARCHAR(30) NOT NULL DEFAULT 'Operational',
      purchase_date DATE,
      warranty_expiry DATE,
      last_maintenance DATE,
      next_maintenance DATE,
      last_calibration DATE,
      next_calibration DATE,
      utilization_hours NUMERIC(10,1) NOT NULL DEFAULT 0 CHECK (utilization_hours >= 0),
      created_at TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS maintenance (
      id SERIAL PRIMARY KEY,
      equipment_id INT NOT NULL REFERENCES equipment(id) ON DELETE CASCADE,
      maintenance_type VARCHAR(50) NOT NULL,
      scheduled_date DATE NOT NULL,
      completed_date DATE,
      technician VARCHAR(120),
      notes TEXT,
      status VARCHAR(30) NOT NULL DEFAULT 'Scheduled',
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS calibration (
      id SERIAL PRIMARY KEY,
      equipment_id INT NOT NULL REFERENCES equipment(id) ON DELETE CASCADE,
      calibration_date DATE NOT NULL,
      next_due_date DATE NOT NULL,
      technician VARCHAR(120),
      certificate_no VARCHAR(100),
      result VARCHAR(30) NOT NULL DEFAULT 'Passed',
      notes TEXT,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS service_history (
      id SERIAL PRIMARY KEY,
      equipment_id INT NOT NULL REFERENCES equipment(id) ON DELETE CASCADE,
      service_date DATE NOT NULL,
      issue VARCHAR(200) NOT NULL,
      action_taken TEXT,
      technician VARCHAR(120),
      downtime_hours NUMERIC(8,1) NOT NULL DEFAULT 0 CHECK (downtime_hours >= 0),
      cost NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (cost >= 0),
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id SERIAL PRIMARY KEY,
      action VARCHAR(40) NOT NULL,
      entity_type VARCHAR(40) NOT NULL,
      entity_id INT,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    ALTER TABLE equipment ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

    CREATE INDEX IF NOT EXISTS idx_equipment_status ON equipment(status);
    CREATE INDEX IF NOT EXISTS idx_equipment_next_maintenance ON equipment(next_maintenance);
    CREATE INDEX IF NOT EXISTS idx_equipment_next_calibration ON equipment(next_calibration);
    CREATE INDEX IF NOT EXISTS idx_maintenance_equipment ON maintenance(equipment_id);
    CREATE INDEX IF NOT EXISTS idx_calibration_equipment ON calibration(equipment_id);
    CREATE INDEX IF NOT EXISTS idx_service_equipment ON service_history(equipment_id);
    CREATE INDEX IF NOT EXISTS idx_audit_created_at ON audit_logs(created_at DESC);
  `);

  const count = await pool.query("SELECT COUNT(*)::int AS count FROM equipment");
  if (count.rows[0].count === 0) {
    await pool.query(`
      INSERT INTO equipment
      (asset_tag,name,category,manufacturer,model,serial_number,department,location,status,purchase_date,warranty_expiry,last_maintenance,next_maintenance,last_calibration,next_calibration,utilization_hours)
      VALUES
      ('BM-ICU-001','Patient Monitor','Monitoring','Philips','IntelliVue MX450','PH-MX450-001','ICU','ICU Bay 1','Operational','2024-02-10','2027-02-10','2026-07-10','2026-10-10','2026-04-12','2026-10-12',1240.5),
      ('BM-OT-014','Anesthesia Machine','Life Support','Drager','Atlan A350','DR-ATLAN-014','Operation Theatre','OT 2','Operational','2023-08-18','2026-08-18','2026-05-18','2026-08-28','2026-02-20','2026-08-20',2145.0),
      ('BM-RAD-006','Infusion Pump','Infusion','B. Braun','Infusomat Space','BB-SPACE-006','Radiology','Prep Room','Maintenance','2022-11-02','2025-11-02','2026-06-05','2026-09-05','2026-03-05','2026-09-05',3120.2),
      ('BM-CCU-009','Defibrillator','Emergency','ZOLL','R Series','ZL-RS-009','CCU','Crash Cart 3','Operational','2024-05-22','2028-05-22','2026-06-22','2026-09-22','2026-05-22','2026-11-22',680.0);
    `);
  }
}
