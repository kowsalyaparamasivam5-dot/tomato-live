const { Queue, Worker } = require('bullmq');
const { pool, tx } = require('./db');
const { connect, redis } = require('./redis');
const geo = require('./geo');
const { publish } = require('./events');
const { offerTtlSec, dispatchRadiusKm } = require('./config');
const { AppError } = require('./errors');

const queue = new Queue('dispatch', { connection: connect() });

// Orders still looking for a rider live in Redis, so an idle system never touches Postgres
const WAITING = 'dispatch:waiting';

// jobId de-duplicates: one queued job per order at a time
const addJob = (orderId) =>
  queue.add('dispatch', { orderId }, { jobId: `d-${orderId}`, removeOnComplete: true, removeOnFail: true });

async function enqueue(orderId) {
  await redis.zadd(WAITING, 'NX', Date.now(), orderId);
  await addJob(orderId);
}

async function dispatchOrder(orderId) {
  await tx(async (db) => {
    // Lock order first, rider second. Same lock order everywhere = no deadlocks.
    const { rows } = await db.query(
      `SELECT o.*, r.lat AS r_lat, r.lng AS r_lng FROM orders o
       JOIN users r ON r.id = o.restaurant_id WHERE o.id=$1 FOR UPDATE OF o`, [orderId]);
    const o = rows[0];
    if (!o || o.status !== 'READY' || o.rider_id) {
      await redis.zrem(WAITING, orderId);
      return;
    }

    await db.query(`UPDATE offers SET status='EXPIRED'
      WHERE order_id=$1 AND status='PENDING' AND expires_at <= clock_timestamp()`, [orderId]);
    const live = await db.query(`SELECT 1 FROM offers WHERE order_id=$1 AND status='PENDING'`, [orderId]);
    if (live.rowCount) return;

    // Riders who ignored this order get another chance only after 2 minutes
    const tried = await db.query(`SELECT rider_id FROM offers
      WHERE order_id=$1 AND created_at > now() - interval '2 minutes'`, [orderId]);
    const skip = new Set(tried.rows.map((t) => t.rider_id));

    const nearby = await geo.nearestOnline(o.r_lat, o.r_lng, dispatchRadiusKm);
    for (const riderId of nearby) {
      if (skip.has(riderId)) continue;
      // SKIP LOCKED: if another worker is looking at this rider, move to the next one
      const rider = await db.query(
        `SELECT load, capacity FROM users WHERE id=$1 AND role='rider' FOR UPDATE SKIP LOCKED`, [riderId]);
      if (!rider.rowCount) continue;
      const pending = await db.query(`SELECT count(*)::int AS n FROM offers
        WHERE rider_id=$1 AND status='PENDING' AND expires_at > clock_timestamp()`, [riderId]);
      // Open offers reserve capacity too
      if (rider.rows[0].load + pending.rows[0].n >= rider.rows[0].capacity) continue;

      await db.query(`INSERT INTO offers (order_id,rider_id,expires_at)
        VALUES ($1,$2, clock_timestamp() + make_interval(secs => $3))`, [orderId, riderId, offerTtlSec]);
      return;
    }
  });
}

async function acceptOffer(riderId, offerId) {
  const found = await pool.query('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
  if (!found.rowCount) throw new AppError(404, 'NOT_FOUND', 'Offer not found');
  const orderId = found.rows[0].order_id;

  const result = await tx(async (db) => {
    const o = (await db.query('SELECT status, rider_id FROM orders WHERE id=$1 FOR UPDATE', [orderId])).rows[0];
    const offer = (await db.query(
      'SELECT status, expires_at > clock_timestamp() AS live FROM offers WHERE id=$1', [offerId])).rows[0];

    // Retried accept by the winner is a success, not an error
    if (offer.status === 'ACCEPTED' && o.rider_id === riderId) return { repeat: true };
    if (offer.status !== 'PENDING' || !offer.live) {
      throw new AppError(409, 'OFFER_EXPIRED', 'This offer is no longer open');
    }
    if (o.status !== 'READY' || o.rider_id) {
      throw new AppError(409, 'ORDER_UNAVAILABLE', 'Order is no longer available');
    }
    // Conditional update: capacity can never be exceeded
    const cap = await db.query('UPDATE users SET load = load + 1 WHERE id=$1 AND load < capacity', [riderId]);
    if (!cap.rowCount) throw new AppError(409, 'CAPACITY_FULL', 'You are already at capacity');
    await db.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
    await db.query('UPDATE orders SET rider_id=$1 WHERE id=$2', [riderId, orderId]);
    await db.query(`INSERT INTO order_events (order_id,type) VALUES ($1,'RIDER_ASSIGNED')`, [orderId]);
    return { repeat: false };
  });

  if (!result.repeat) {
    await redis.sadd(`rider:${riderId}:orders`, orderId);
    await publish(orderId, 'rider_assigned', { order_id: orderId, rider_id: riderId });
  }
  return { offer_id: offerId, order_id: orderId, rider_id: riderId, status: 'ACCEPTED' };
}

// Retries expired offers and orders that had no rider nearby. Gives up after 1 hour.
async function sweep() {
  await geo.sweepOffline();
  await redis.zremrangebyscore(WAITING, '-inf', Date.now() - 3600000);
  const ids = await redis.zrange(WAITING, 0, 499);
  await Promise.all(ids.map(addJob));
}

// After a restart of the app or Redis, rebuild the waiting list from Postgres
async function recover() {
  const { rows } = await pool.query(
    `SELECT id FROM orders WHERE status='READY' AND rider_id IS NULL
     AND created_at > now() - interval '1 hour'`);
  await Promise.all(rows.map((r) => enqueue(r.id)));
}

function startWorker() {
  const worker = new Worker('dispatch', (job) => dispatchOrder(job.data.orderId),
    { connection: connect(), concurrency: 8 });
  worker.on('failed', (job, e) => console.error('dispatch failed', job?.data, e.message));
  const safeRecover = () => recover().catch((e) => console.error('recover', e.message));
  safeRecover();
  redis.on('ready', safeRecover);
  setInterval(() => sweep().catch((e) => console.error('sweep', e.message)), 2000);
}

module.exports = { enqueue, acceptOffer, startWorker };
