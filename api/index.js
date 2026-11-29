const dotenv = require('dotenv');
const path = require('path');

// Load .env for local dev; on Vercel env vars are injected automatically
dotenv.config({ path: path.join(process.cwd(), '.env') });
if (!process.env.MONGODB_URI) dotenv.config();

const { app, connectDB } = require('../app');

// Pre-connect at module load (cold start)
connectDB().catch(() => {});

module.exports = app;
