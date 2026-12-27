const crypto = require('crypto');
const { z } = require('zod');
const { tx } = require('./db');
const { webhookSecret } = require('./config');
const { AppError, h, parse } = require('./errors');
const { publish } = require('./events');

function verify(header, raw) {
  const parts = Object.fromEntries(String(header || '').split(',').map((p) => p.trim().split('=')));
  const t = Number(parts.t);
  if (!t || !/^[0-9a-f]{64}$/i.test(parts.v1 || '')) throw new AppError(401, 'BAD_SIGNATURE', 'Missing or malformed signature');
  const expected = crypto.createHmac('sha256', webhookSecret).update(`${parts.t}.`).update(raw).digest();
  // Constant-time compare prevents timing attacks
  if (!crypto.timingSafeEqual(expected, Buffer.from(parts.v1, 'hex'))) {
    throw new AppError(401, 'BAD_SIGNATURE', 'Signature does not match');
  }
  // Old signatures are refused, so a captured request cannot be replayed later
  if (Math.abs(Date.now() / 1000 - t) > 300) throw new AppError(401, 'STALE_SIGNATURE', 'Timestamp outside 5 minutes');
}

const webhook = h(async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  verify(req.get('x-signature'), raw);
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { throw new AppError(400, 'INVALID_JSON', 'Body is not valid JSON'); }
  const e = parse(z.object({
    id: z.string().min(1).max(200),
    type: z.string(),
    data: z.object({ order_id: z.string().uuid(), amount: z.number() }),
  }), body);
  if (e.type !== 'payment.succeeded') return res.json({ received: true, ignored: true });

  const duplicate = await tx(async (db) => {
    const o = (await db.query('SELECT total, paid, status FROM orders WHERE id=$1 FOR UPDATE', [e.data.order_id])).rows[0];
    if (!o) throw new AppError(404, 'NOT_FOUND', 'Order not found');
    if (Math.abs(Number(o.total) - e.data.amount) > 0.001) {
      throw new AppError(422, 'AMOUNT_MISMATCH', 'Amount does not match order total');
    }
    const ins = await db.query(
      'INSERT INTO payment_events (id,order_id) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [e.id, e.data.order_id]);
    if (!ins.rowCount || o.paid) return true;
    await db.query('UPDATE orders SET paid=true WHERE id=$1', [e.data.order_id]);
    await db.query(`INSERT INTO order_events (order_id,type) VALUES ($1,'PAID')`, [e.data.order_id]);
    return false;
  });
  if (!duplicate) await publish(e.data.order_id, 'payment', { order_id: e.data.order_id, paid: true });
  res.json({ received: true, duplicate });
});

module.exports = { webhook };
