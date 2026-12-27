const express = require('express');
const rateLimit = require('express-rate-limit');
const swagger = require('swagger-ui-express');
const config = require('./config');
const { migrate, pool } = require('./db');
const { redis } = require('./redis');
const { router: authRouter, auth, seedUsers } = require('./auth');
const { AppError, errorHandler, h } = require('./errors');
const { webhook } = require('./payments');
const { ask } = require('./support');
const { startWorker } = require('./dispatch');

const app = express();
app.set('trust proxy', 1);

// Must be before express.json(): the signature covers the exact raw bytes
app.post('/api/payments/webhook', express.raw({ type: '*/*', limit: '100kb' }), webhook);
app.use(express.json({ limit: '100kb' }));

const limiter = (limit, key) => rateLimit({
  windowMs: 60000, limit, standardHeaders: true, legacyHeaders: false, ...(key && { keyGenerator: key }),
  handler: (req, res, next) => next(new AppError(429, 'RATE_LIMITED', 'Too many requests, slow down')),
});

app.get('/', (req, res) => res.json({ name: 'Tomato Live', docs: '/docs', health: '/health' }));
app.get('/health', h(async (req, res) => {
  await Promise.all([pool.query('SELECT 1'), redis.ping()]);
  res.json({ ok: true });
}));
app.use('/docs', swagger.serve, swagger.setup(require('./openapi')));
app.use('/api/auth', limiter(60), authRouter);
app.use('/api/orders', require('./orders'));
app.use('/api/riders', require('./riders'));
app.post('/api/support/ask', auth('customer', 'admin'), limiter(30, (req) => req.user.id), ask);
if (config.evalEnabled) app.use('/api/eval', require('./eval'));
app.use((req, res, next) => next(new AppError(404, 'NOT_FOUND', 'Route not found')));
app.use(errorHandler);

(async () => {
  await migrate();
  await seedUsers();
  startWorker();
  app.listen(config.port, () => console.log(`listening on ${config.port}`));
})().catch((e) => { console.error(e); process.exit(1); });
