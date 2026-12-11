# RES — Complete Restaurant Management System

A full-stack, real-time Restaurant Management System connecting **Customer**, **Chef**, **Waiter**, and **Manager** interfaces over a unified Express + Socket.IO + relational SQLite backend.

## Architecture
- `server/`: Express 4, TypeScript, Socket.IO, `node:sqlite` (WAL + Foreign Keys + ACID Transactions), Zod validation, JWT HTTP-only cookies, HMAC-SHA256 QR signatures, Multer image uploads.
- `client/`: React 19, TypeScript, Vite, Tailwind CSS v4, `html5-qrcode` camera QR scanner, Recharts analytics, Socket.IO client with automatic reconnect sync.

## Local Setup & Run
1. Install dependencies (if behind a Windows system CA proxy, set `$env:NODE_OPTIONS="--use-system-ca"`):
   ```powershell
   npm.cmd --prefix server install
   npm.cmd --prefix client install
   ```
2. Copy `server/.env.example` to `server/.env` and configure secrets (optional `PHONEPE_*`, `UPI_VPA`, `GEMINI_API_KEY`).
3. Start the backend (automatically initializes schema and seeds initial restaurant data):
   ```powershell
   npm.cmd --prefix server run dev
   ```
4. Start the frontend in a second terminal:
   ```powershell
   npm.cmd --prefix client run dev
   ```
5. Open `http://localhost:5173`.

## Seeded Staff Credentials
All seeded staff accounts use password `Password123!`:
- **Manager**: `manager@res.local` -> `/manager`
- **Chef**: `chef@res.local` -> `/chef`
- **Waiter**: `waiter@res.local` -> `/waiter`

## Automated Acceptance Tests
```powershell
npm.cmd --prefix server test
```
