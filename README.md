# MediTrack — Biomedical Equipment Management System

MediTrack is a full-stack biomedical equipment management application designed to centralize hospital equipment records, preventive maintenance, calibration, warranty tracking and service history.

## Technology stack

- **Frontend:** React, TypeScript, Vite
- **Backend:** Node.js, Express, TypeScript
- **Database:** PostgreSQL
- **Cache:** Redis
- **API:** REST
- **DevOps:** Docker + Docker Compose
- **Version control:** Git/GitHub

## Features

- Equipment registry with search and status filters
- Create, edit and delete equipment records
- Preventive/corrective maintenance records
- Calibration records with next-due tracking
- Warranty status tracking
- Service history with downtime and cost
- Dashboard compliance alerts
- Redis dashboard caching with graceful fallback when Redis is unavailable
- PostgreSQL transactions for related maintenance/calibration updates
- Backend input validation and parameterized SQL queries
- Audit log for equipment and maintenance/calibration changes
- Production-style frontend container using Nginx
- Environment-based API/database configuration

## Project structure

```text
meditrack-biomed/
├── backend/
│   ├── src/
│   │   ├── db.ts
│   │   └── server.ts
│   ├── .env.example
│   ├── Dockerfile
│   ├── package.json
│   └── tsconfig.json
├── frontend/
│   ├── src/
│   │   ├── main.tsx
│   │   └── styles.css
│   ├── .env.example
│   ├── Dockerfile
│   ├── nginx.conf
│   ├── package.json
│   └── vite.config.ts
├── .env.example
├── .gitignore
├── docker-compose.yml
└── README.md
```

## Run with Docker (recommended)

Requirements: Docker Desktop.

1. Open a terminal in the `meditrack-biomed` folder.
2. Copy `.env.example` to `.env` and change `POSTGRES_PASSWORD` before sharing a deployed environment.
3. Start everything:

```bash
docker compose up --build
```

Open:

- Frontend: http://localhost:5173
- API: http://localhost:4000
- API health: http://localhost:4000/api/health

The first startup creates the PostgreSQL tables and sample records automatically. If an existing PostgreSQL volume is reused, the startup also adds the newer `updated_at` field safely.

To stop:

```bash
docker compose down
```

To remove the demo database volume as well:

```bash
docker compose down -v
```

## Run without Docker

Install Node.js 20+ and run PostgreSQL and Redis locally.

Backend:

```bash
cd backend
copy .env.example .env
npm install
npm run dev
```

Frontend, in another terminal:

```bash
cd frontend
copy .env.example .env
npm install
npm run dev
```

For PowerShell, `copy` can also be written as:

```powershell
Copy-Item .env.example .env
```

## Production frontend build

The Docker frontend uses a multi-stage build:

```text
React/TypeScript → Vite production build → Nginx
```

Nginx serves the frontend and proxies `/api/*` requests to the backend container. This avoids hardcoding `localhost` into the deployed application.

## REST API

### Health and dashboard

- `GET /api/health`
- `GET /api/dashboard`

### Equipment

- `GET /api/equipment?search=&status=`
- `POST /api/equipment`
- `PUT /api/equipment/:id`
- `DELETE /api/equipment/:id`

### Maintenance

- `GET /api/maintenance`
- `POST /api/maintenance`

### Calibration

- `GET /api/calibration`
- `POST /api/calibration`

### Service history

- `GET /api/services`
- `POST /api/services`

### Warranty and audit

- `GET /api/warranties`
- `GET /api/audit-logs?limit=100`

## Engineering decisions worth explaining in an interview

1. **Relational model:** equipment is the parent entity; maintenance, calibration and service history reference it using foreign keys.
2. **Data integrity:** maintenance/calibration creation uses database transactions so the related equipment schedule is updated together with the record.
3. **Caching:** the dashboard is cached in Redis for 30 seconds. Redis failures do not stop the application.
4. **Security basics:** SQL uses parameterized queries, request data is validated on the backend, and credentials are supplied through environment variables for deployment.
5. **Auditability:** important create/update/delete operations are recorded in `audit_logs`.
6. **Deployment:** the frontend is compiled for production and served through Nginx; `/api` is reverse-proxied to the backend container.

## Important note for GitHub

Do **not** commit `.env` files or real production credentials. Commit only the `.env.example` templates. The included `.gitignore` already ignores `.env` files.

## Demo data

The application inserts four sample biomedical assets when the database is empty. Replace them with your own demo data if the interviewer asks for a fresh hospital dataset.
