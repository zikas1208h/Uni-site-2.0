# HNU University Portal — Backend API

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-4.x-000000?style=flat-square&logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose%208-47A248?style=flat-square&logo=mongodb&logoColor=white)
![Zod](https://img.shields.io/badge/Validation-Zod-3E67B1?style=flat-square)
![Deployment](https://img.shields.io/badge/Deploy-Railway%20%7C%20Vercel-0B0D0E?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-2EA44F?style=flat-square)

Production-grade Node.js & Express REST API powering the **HNU University Portal** ([Live Portal](https://hnu-portal.vercel.app/) · [Frontend Repository](https://github.com/zikas1208h/Uni-site-Frontend)).

Built around a shared Express app factory (`app.js`) that runs identically on stateful clustered Node.js servers (Railway) and serverless functions (Vercel).

---

## System Architecture

```mermaid
flowchart LR
    Client["HNU Portal Frontend (React + Vite)"] --> Proxy["Vercel Same-Origin /api Proxy"]
    Proxy --> App["Shared Express App Factory (app.js)"]
    App --> MW["Security, Rate Limiters, JWT/RBAC & Zod Middleware"]
    MW --> Routes["14 Modular API Routers"]
    Routes --> DB["MongoDB Atlas (14 Mongoose Models)"]
    Routes --> Cloud["Cloudinary (Course Materials)"]
    Routes --> Mail["SMTP / Resend (OTP & Notifications)"]
```

### Authentication & Refresh Rotation Flow

```mermaid
sequenceDiagram
    participant C as Client
    participant A as /api/auth
    participant DB as MongoDB (User & RefreshSession)
    participant M as Mailer (SMTP / Resend)

    C->>A: POST /api/auth/login (rate-limited)
    A->>DB: Verify bcrypt password & create RefreshSession
    A-->>C: Short-lived JWT Access Token + Refresh Cookie
    C->>A: POST /api/auth/refresh
    A->>DB: Validate & rotate RefreshSession
    A-->>C: Fresh Access Token + Rotated Refresh Session
    C->>A: POST /api/auth/forgot-password
    A->>M: Send OTP verification code
    C->>A: POST /api/auth/reset-password (OTP + new password)
    A->>DB: Update hashed password & invalidate sessions
```

---

## API Modules & Endpoints

| Prefix | Responsibility |
| :--- | :--- |
| `GET /` · `GET /health` | API version status (`1.1.0`) and live MongoDB connectivity probe |
| `/api/auth` | Login, registration, refresh token rotation, OTP verification & password reset |
| `/api/students` | Student profiles, rosters, and academic record management |
| `/api/courses` | Course catalog, creation, updates, and instructor assignments |
| `/api/registration` | Enrollment periods and student course registration workflows |
| `/api/schedule` | Timetable configuration and personalized student/staff schedules |
| `/api/assignments` | Assignment creation, deadlines, and attachment management |
| `/api/submissions` | Student assignment submissions and grading feedback |
| `/api/quizzes` | Quiz builder, timed quiz attempts, and automated scoring |
| `/api/grades` | Grade entry, GPA calculations, and grade distribution statistics |
| `/api/materials` | Lecture/lab material uploads and delivery via Cloudinary |
| `/api/notifications` | Role-targeted academic announcements and alerts |
| `/api/dashboard` | Role-specific metrics and overview analytics |
| `/api/import` | Automated PDF roster/record parsing (`pdf-parse`, rate-limited) |
| `/api/export` | Structured Excel (`exceljs`) and ZIP archive (`archiver`) exports (rate-limited) |

*Dedicated rate limiters protect `/api/`, all `/api/auth/*` sensitive actions (`login`, `register`, `refresh`, `send-otp`, `verify-otp`, `setup-credentials`, `forgot-password`, `reset-password`), `/api/import`, and `/api/export`.*

---

## Security & Engineering Highlights

- **5-Role RBAC:** Enforced across `student`, `doctor`, `assistant`, `admin`, and `superadmin`.
- **Defense in Depth:** `helmet`, strict CORS origin validation, `express-mongo-sanitize`, `bcryptjs`, `zod` schema validation, `cookie-parser`, and endpoint-scoped `express-rate-limit`.
- **Observability & Performance:** Structured JSON logging (`pino`), HTTP compression, lazy-loaded heavy dependencies for low Vercel serverless cold-start latency, and multi-worker clustering (`cluster.js`).
- **Auditability:** Persistent `AuditLog` model tracking privileged administrative actions.

---

## Environment Variables

Copy `.env.example` to `.env` and configure:

| Variable | Description |
| :--- | :--- |
| `PORT` | HTTP server port for standalone/clustered Node runs |
| `MONGODB_URI` | MongoDB connection string |
| `JWT_SECRET` | Secret key used to sign JWT access/refresh tokens |
| `NODE_ENV` | Runtime environment (`development` / `production`) |
| `SMTP_SERVICE` | Email transport service identifier for OTP delivery |
| `SMTP_USER` | SMTP account username / sender email |
| `SMTP_PASS` | SMTP account password / app password |

---

## Available Scripts

| Command | Action |
| :--- | :--- |
| `npm start` | Launch multi-worker clustered server (`node cluster.js`) |
| `npm run start:single` | Launch single-process Node server (`node server.js`) |
| `npm run dev` | Run development server with auto-reload (`nodemon server.js`) |
| `npm test` | Execute Node test suite (`node --test tests/*.test.js`) |
| `npm run ensure-indexes` | Create/verify MongoDB indexes (`scripts/ensure-indexes.js`) |
| `npm run seed` | Seed initial database records (`seed.js`) |
| `npm run verify` | Run setup verification checks (`verify-setup.js`) |

---

## Local Setup

```bash
git clone https://github.com/zikas1208h/Uni-site-2.0.git
cd Uni-site-2.0
npm install
cp .env.example .env
npm run dev
```

*Requires Node.js `>= 20.0.0`.*

---

## Related Links & License
- **Frontend:** [zikas1208h/Uni-site-Frontend](https://github.com/zikas1208h/Uni-site-Frontend)
- **Live Portal:** [https://hnu-portal.vercel.app](https://hnu-portal.vercel.app)
- **License:** [MIT License](LICENSE)
- **Author:** **Mazen Hossam** — [Zikas1208h@gmail.com](mailto:Zikas1208h@gmail.com)
