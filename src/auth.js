const router = require('express').Router();
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { pool } = require('./db');
const { jwtSecret, adminEmail, adminPassword } = require('./config');
const { AppError, h, parse } = require('./errors');

const sign = (user) => jwt.sign({ sub: user.id, role: user.role }, jwtSecret, { expiresIn: '60d' });

const auth = (...roles) => (req, res, next) => {
  const header = req.get('authorization') || '';
  // ?token= exists because browser EventSource cannot send headers
  const token = header.startsWith('Bearer ') ? header.slice(7) : (req.path.endsWith('/track') ? req.query.token : null);
  try {
    const p = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
    req.user = { id: p.sub, role: p.role };
  } catch {
    return next(new AppError(401, 'UNAUTHORIZED', 'Missing or invalid token'));
  }
  if (roles.length && !roles.includes(req.user.role)) {
    return next(new AppError(403, 'FORBIDDEN', 'Your role cannot do this'));
  }
  next();
};

const email = z.string().email().transform((s) => s.toLowerCase());

router.post('/register', h(async (req, res) => {
  const b = parse(z.object({
    role: z.enum(['customer', 'restaurant', 'rider']),
    name: z.string().min(1).max(100),
    email,
    password: z.string().min(8).max(72),
    lat: z.number().min(-85).max(85).optional(),
    lng: z.number().min(-180).max(180).optional(),
  }), req.body);
  const { rows } = await pool.query(
    `INSERT INTO users (role,name,email,password_hash,lat,lng) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (email) DO NOTHING RETURNING id, role`,
    [b.role, b.name, b.email, await bcrypt.hash(b.password, 10), b.lat ?? null, b.lng ?? null]);
  if (!rows[0]) throw new AppError(409, 'EMAIL_TAKEN', 'Email already registered');
  res.status(201).json({ id: rows[0].id, role: rows[0].role, token: sign(rows[0]) });
}));

router.post('/login', h(async (req, res) => {
  const b = parse(z.object({ email, password: z.string() }), req.body);
  const { rows } = await pool.query('SELECT id, role, password_hash FROM users WHERE email=$1', [b.email]);
  if (!rows[0] || !(await bcrypt.compare(b.password, rows[0].password_hash))) {
    throw new AppError(401, 'BAD_CREDENTIALS', 'Wrong email or password');
  }
  res.json({ id: rows[0].id, role: rows[0].role, token: sign(rows[0]) });
}));

// Admin and demo logins for reviewers, created only when the env values are set
async function seedUsers() {
  const add = async (role, mail, password, lat = null, lng = null) =>
    pool.query(
      `INSERT INTO users (role,name,email,password_hash,lat,lng) VALUES ($1,$1,$2,$3,$4,$5)
       ON CONFLICT (email) DO NOTHING`,
      [role, mail.toLowerCase(), await bcrypt.hash(password, 10), lat, lng]);
  if (adminEmail && adminPassword) await add('admin', adminEmail, adminPassword);
  const demo = process.env.DEMO_PASSWORD;
  if (demo) {
    await add('customer', 'customer@demo.test', demo);
    await add('restaurant', 'restaurant@demo.test', demo, 13.0827, 80.2707);
    await add('rider', 'rider@demo.test', demo);
  }
}

module.exports = { router, auth, sign, seedUsers };
