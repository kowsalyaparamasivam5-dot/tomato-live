const { pool } = require('./db');
const geo = require('./geo');
const { prepMinutes } = require('./config');
const { AppError, uuid } = require('./errors');

const SELECT = `SELECT o.*, r.lat AS r_lat, r.lng AS r_lng, r.name AS restaurant_name
  FROM orders o JOIN users r ON r.id = o.restaurant_id WHERE o.id = $1`;

// Loads an order and enforces who may see it
async function loadOrder(id, user) {
  uuid(id, 'Order');
  const { rows } = await pool.query(SELECT, [id]);
  const o = rows[0];
  const allowed = o && (!user || user.role === 'admin' ||
    [o.customer_id, o.restaurant_id, o.rider_id].includes(user.id));
  if (!allowed) throw new AppError(404, 'NOT_FOUND', 'Order not found');
  return o;
}

async function eta(o, rider) {
  if (['DELIVERED', 'CANCELLED'].includes(o.status)) return null;
  const restaurant = { lat: o.r_lat, lng: o.r_lng };
  const drop = { lat: o.drop_lat, lng: o.drop_lng };
  if (o.status === 'PICKED_UP') return geo.travelSec(rider || restaurant, drop);
  let prepLeft = 0;
  if (o.status !== 'READY') {
    prepLeft = Math.max(60, prepMinutes * 60 - Math.round((Date.now() - o.created_at) / 1000));
  }
  const toRestaurant = rider ? geo.travelSec(rider, restaurant) : 300;
  return Math.max(prepLeft, toRestaurant) + geo.travelSec(restaurant, drop);
}

async function orderJson(o) {
  const rider = o.rider_id ? await geo.position(o.rider_id) : null;
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    paid: o.paid,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    drop: { lat: o.drop_lat, lng: o.drop_lng },
    rider_location: ['DELIVERED', 'CANCELLED'].includes(o.status) ? null : rider,
    eta_seconds: await eta(o, rider),
    created_at: o.created_at,
  };
}

module.exports = { loadOrder, orderJson };
