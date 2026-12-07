# HNU University Portal — Backend API

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![Express](https://img.shields.io/badge/Express-4.x-000000?style=flat-square&logo=express&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose-47A248?style=flat-square&logo=mongodb&logoColor=white)
![Zod](https://img.shields.io/badge/Validation-Zod-3E67B1?style=flat-square)
![Deployment](https://img.shields.io/badge/Deploy-Railway%20%7C%20Vercel-0B0D0E?style=flat-square)

Production-grade Node.js & Express REST API powering the **HNU University Portal** ([Live Portal](https://hnu-portal.vercel.app/) · [Frontend Repository](https://github.com/zikas1208h/Uni-site-Frontend)).

Designed with a shared Express app factory (`app.js`) that runs seamlessly on both stateful Node.js/clustered servers (Railway) and serverless deployments (Vercel).

---

## Key Features

- **5-Role RBAC:** Granular authorization across `student`, `doctor`, `assistant`, `admin`, and `superadmin` roles.
- **Hardened Authentication:** JWT access tokens with rotating refresh sessions (`RefreshSession`), OTP password reset (`nodemailer` / `resend`), `bcryptjs` hashing, `helmet`, `express-rate-limit`, `express-mongo-sanitize`, strict CORS origin checks, and `zod` input validation.
- **Complete Academic Domain (14 Models & 14 Route Modules):**
  - Auth & session lifecycle, student & staff management, courses, registration periods, schedules & schedule config
  - Assignments & submissions, quizzes & quiz attempts, grade management & statistics
  - Course materials (Cloudinary), notifications, dashboard analytics, and audit logs
- **Document Import & Export:** Automated PDF parsing (`pdf-parse`), structured Excel report generation (`exceljs`), and downloadable ZIP archives (`archiver`).
- **Observability & Performance:** Structured logging via `pino`, response compression, lazy-loaded heavy dependencies for fast serverless cold starts, and multi-worker clustering (`cluster.js`).

---

## Tech Stack

| Layer | Technologies |
| :--- | :--- |
| **Runtime & Framework** | Node.js (`>=20`), Express 4 |
| **Database & ODM** | MongoDB, Mongoose 8 |
| **Auth & Security** | JSON Web Tokens, bcryptjs, Helmet, Zod, Express Rate Limit, Mongo Sanitize, CORS |
| **Files & Comms** | Cloudinary, ExcelJS, pdf-parse, Archiver, Nodemailer, Resend |
| **Logging & Deployment** | Pino, Railway (`server.js` / `cluster.js` / `Procfile`), Vercel Serverless (`api/index.js`) |

---

## Project Structure

```text
├── api/          # Vercel serverless entry point
├── middleware/   # Auth, RBAC, validation, error handling, security
├── models/       # 14 Mongoose schemas (User, Course, Quiz, Grade, AuditLog, etc.)
├── routes/       # 14 modular Express routers
├── scripts/      # Maintenance & utility scripts
├── tests/        # Backend test suite
├── utils/        # Helpers, mailers, file processors, logging
├── validation/   # Zod request validation schemas
├── app.js        # Shared Express app factory
├── server.js     # Standalone Node HTTP server
└── cluster.js    # Clustered worker entry point
```

---

## Local Setup

### Prerequisites
- Node.js `>= 20.0.0`
- MongoDB connection URI

### Installation & Run
```bash
git clone https://github.com/zikas1208h/Uni-site-2.0.git
cd Uni-site-2.0
npm install
cp .env.example .env
# Fill in your MongoDB URI, JWT secrets, Cloudinary, and email credentials in .env
npm start
```

---

## Related Repositories
- **Frontend:** [zikas1208h/Uni-site-Frontend](https://github.com/zikas1208h/Uni-site-Frontend)
- **Live App:** [https://hnu-portal.vercel.app](https://hnu-portal.vercel.app)

## Author
**Mazen Hossam** — [Zikas1208h@gmail.com](mailto:Zikas1208h@gmail.com)
