const router = require('express').Router();
const crypto = require('crypto');
const { z } = require('zod');
const { pool, tx } = require('./db');
const { redis } = require('./redis');
const { auth } = require('./auth');
const { AppError, h, parse, uuid } = require('./errors');
const { loadOrder, orderJson } = require('./view');
const { enqueue } = require('./dispatch');
const { publish, subscribe } = require('./events');
const geo = require('./geo');

const point = z.object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) });

// The contract does not fix field names, so common spellings are accepted
function normalize(body = {}) {
  const b = { ...body };
  b.restaurant_id ??= b.restaurantId;
  b.total ??= b.amount;
  b.drop ??= b.delivery_location ?? b.deliveryLocation ?? b.dropoff;
  if (Array.isArray(b.items)) {
    b.items = b.items.map((i) => (i && typeof i === 'object' ? { ...i, qty: i.qty ?? i.quantity } : i));
  }
  return b;
}

const createSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.object({
    name: z.string().max(100).optional(),
    qty: z.number().int().positive().max(100).default(1),
    price: z.number().positive().max(100000).optional(),
  }).passthrough()).max(50).default([]),
  total: z.number().positive().max(10000000).optional(),
  drop: point.optional(),
});

router.post('/', auth('customer'), h(async (req, res) => {
  const key = req.get('idempotency-key');
  if (!key || key.length > 200) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header');
  const b = parse(createSchema, normalize(req.body));

  const restaurant = (await pool.query(
    `SELECT lat,lng FROM users WHERE id=$1 AND role='restaurant'`, [b.restaurant_id])).rows[0];
  if (!restaurant) throw new AppError(400, 'UNKNOWN_RESTAURANT', 'Restaurant not found');
  if (restaurant.lat == null) throw new AppError(400, 'RESTAURANT_NO_LOCATION', 'Restaurant has no location');

  const fromItems = b.items.length && b.items.every((i) => i.price)
    ? b.items.reduce((s, i) => s + i.price * i.qty, 0) : null;
  const total = fromItems ?? b.total;
  if (!total) throw new AppError(400, 'VALIDATION_ERROR', 'Send priced items or a total');

  const drop = b.drop || { lat: restaurant.lat + 0.01, lng: restaurant.lng + 0.01 };
  const hash = crypto.createHash('sha256').update(JSON.stringify(b)).digest('hex');

  const created = await tx(async (db) => {
    // UNIQUE(customer_id, idempotency_key) makes parallel retries safe
    const ins = await db.query(
      `INSERT INTO orders (customer_id,restaurant_id,items,total,drop_lat,drop_lng,idempotency_key,request_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (customer_id,idempotency_key) DO NOTHING RETURNING id`,
      [req.user.id, b.restaurant_id, JSON.stringify(b.items), total.toFixed(2), drop.lat, drop.lng, key, hash]);
    if (ins.rowCount) {
      await db.query(`INSERT INTO order_events (order_id,type) VALUES ($1,'PLACED')`, [ins.rows[0].id]);
    }
    return ins.rows[0]?.id;
  });

  let id = created;
  if (!id) {
    const old = (await pool.query('SELECT id, request_hash FROM orders WHERE customer_id=$1 AND idempotency_key=$2',
      [req.user.id, key])).rows[0];
    if (old.request_hash !== hash) {
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Key was used with a different body');
    }
    id = old.id;
  }
  res.status(created ? 201 : 200).json(await orderJson(await loadOrder(id)));
}));

const NEXT = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

function checkActor(user, o, to) {
  if (user.role === 'admin') return true;
  if (user.role === 'restaurant' && o.restaurant_id === user.id) {
    return to === 'ACCEPTED' || to === 'READY' || (to === 'CANCELLED' && o.status !== 'READY');
  }
  if (user.role === 'rider' && o.rider_id === user.id) return to === 'PICKED_UP' || to === 'DELIVERED';
  if (user.role === 'customer' && o.customer_id === user.id) return to === 'CANCELLED' && o.status === 'PLACED';
  return false;
}

router.post('/:id/status', auth(), h(async (req, res) => {
  uuid(req.params.id, 'Order');
  const { status: to } = parse(z.object({
    status: z.preprocess((v) => (typeof v === 'string' ? v.toUpperCase() : v), z.enum(Object.keys(NEXT))),
  }), req.body);

  const riderId = await tx(async (db) => {
    const o = (await db.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [req.params.id])).rows[0];
    if (!o || (req.user.role !== 'admin' && ![o.customer_id, o.restaurant_id, o.rider_id].includes(req.user.id))) {
      throw new AppError(404, 'NOT_FOUND', 'Order not found');
    }
    if (!NEXT[o.status].includes(to)) {
      throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot move from ${o.status} to ${to}`);
    }
    if (!checkActor(req.user, o, to)) throw new AppError(403, 'FORBIDDEN', 'You cannot make this change');
    if (to === 'ACCEPTED' && !o.paid) throw new AppError(409, 'PAYMENT_REQUIRED', 'Order is not paid yet');
    if (to === 'PICKED_UP' && !o.rider_id) throw new AppError(409, 'NO_RIDER', 'No rider assigned yet');

    await db.query('UPDATE orders SET status=$1 WHERE id=$2', [to, o.id]);
    await db.query('INSERT INTO order_events (order_id,type) VALUES ($1,$2)', [o.id, to]);
    if (to === 'DELIVERED' || to === 'CANCELLED') {
      await db.query(`UPDATE offers SET status='EXPIRED' WHERE order_id=$1 AND status='PENDING'`, [o.id]);
      if (o.rider_id) await db.query('UPDATE users SET load = load - 1 WHERE id=$1', [o.rider_id]);
    }
    return o.rider_id;
  });

  if (riderId && (to === 'DELIVERED' || to === 'CANCELLED')) {
    await redis.srem(`rider:${riderId}:orders`, req.params.id);
  }
  // Only the queue is touched here; dispatch itself runs in the worker
  if (to === 'READY') await enqueue(req.params.id);
  const json = await orderJson(await loadOrder(req.params.id));
  await publish(json.id, 'status', { order_id: json.id, status: to, eta_seconds: json.eta_seconds });
  res.json(json);
}));

router.get('/:id', auth(), h(async (req, res) => {
  res.json(await orderJson(await loadOrder(req.params.id, req.user)));
}));

router.get('/:id/track', auth(), h(async (req, res) => {
  await loadOrder(req.params.id, req.user);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const stop = subscribe(req.params.id, async ({ event, data }) => {
    try {
      if (event === 'location') {
        const o = await loadOrder(req.params.id);
        const json = await orderJson(o);
        send('location', { ...data, eta_seconds: json.eta_seconds, status: json.status });
      } else send(event, data);
    } catch (e) { console.error('sse', e.message); }
  });
  const beat = setInterval(() => res.write(': ping\n\n'), 15000);
  req.on('close', () => { stop(); clearInterval(beat); });
  send('snapshot', await orderJson(await loadOrder(req.params.id)));
}));

module.exports = router;
