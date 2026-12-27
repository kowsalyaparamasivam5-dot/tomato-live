const router = require('express').Router();
const { z } = require('zod');
const { pool } = require('./db');
const { sign } = require('./auth');
const { h, parse } = require('./errors');

const count = z.number().int().min(0).max(1000).default(0);

router.post('/actors', h(async (req, res) => {
  const b = parse(z.object({
    riders: count, restaurants: count, customers: count,
    near: z.object({ lat: z.number().min(-84).max(84), lng: z.number().min(-179).max(179) }),
    rider_capacity: z.number().int().min(1).max(10).default(2),
  }), req.body);

  const make = async (role, n, capacity) => {
    if (!n) return [];
    const jitter = role === 'restaurant' ? 0.005 : 0;
    const { rows } = await pool.query(
      `INSERT INTO users (role,name,lat,lng,capacity)
       SELECT $1, $1 || ' ' || g, $2 + (random()-0.5)*$4, $3 + (random()-0.5)*$4, $5
       FROM generate_series(1,$6) g RETURNING id, role`,
      [role, b.near.lat, b.near.lng, jitter, capacity, n]);
    return rows.map((u) => ({ id: u.id, token: sign(u), ...(role === 'rider' && { capacity }) }));
  };

  res.status(201).json({
    riders: await make('rider', b.riders, b.rider_capacity),
    restaurants: await make('restaurant', b.restaurants, 2),
    customers: await make('customer', b.customers, 2),
  });
}));

module.exports = router;
