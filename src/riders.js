const router = require('express').Router();
const { z } = require('zod');
const { pool } = require('./db');
const { redis } = require('./redis');
const { auth } = require('./auth');
const { AppError, h, parse, uuid } = require('./errors');
const { acceptOffer } = require('./dispatch');
const { publish } = require('./events');
const geo = require('./geo');

// A rider can only act as themself. Checked from the JWT, no database hit.
const self = (req, res, next) =>
  req.user.id === req.params.id ? next() : next(new AppError(403, 'FORBIDDEN', 'Not your account'));

router.post('/:id/location', auth('rider'), self, h(async (req, res) => {
  const { lat, lng } = parse(z.object({
    lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180),
  }), req.body);
  await geo.savePing(req.user.id, lat, lng);
  const orders = await redis.smembers(`rider:${req.user.id}:orders`);
  await Promise.all(orders.map((id) =>
    publish(id, 'location', { order_id: id, rider_location: { lat, lng } })));
  res.json({ ok: true });
}));

router.get('/:id/offers', auth('rider'), self, h(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id, expires_at FROM offers
     WHERE rider_id=$1 AND status='PENDING' AND expires_at > now() ORDER BY created_at`, [req.user.id]);
  res.json({ offers: rows });
}));

router.post('/:id/offers/:offerId/accept', auth('rider'), self, h(async (req, res) => {
  uuid(req.params.offerId, 'Offer');
  res.json(await acceptOffer(req.user.id, req.params.offerId));
}));

module.exports = router;
