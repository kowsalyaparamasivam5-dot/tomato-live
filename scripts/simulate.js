// Creates 200 orders and 100 moving riders, then checks for double assignment.
// Usage: BASE_URL=http://localhost:3000 node scripts/simulate.js
const crypto = require('crypto');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const ORDERS = Number(process.env.ORDERS || 200);
const RIDERS = Number(process.env.RIDERS || 100);
const near = { lat: 13.0827, lng: 80.2707 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, token, body, headers = {}) {
  const raw = body && JSON.stringify(body);
  const res = await fetch(BASE + path, {
    method, body: raw,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

function pay(order) {
  const body = { id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } };
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', SECRET).update(`${t}.${JSON.stringify(body)}`).digest('hex');
  return call('POST', '/api/payments/webhook', null, body, { 'X-Signature': `t=${t},v1=${v1}` });
}

async function main() {
  const actors = (await call('POST', '/api/eval/actors', null,
    { riders: RIDERS, restaurants: 20, customers: 50, near, rider_capacity: 2 })).body;
  const winners = new Map(); // order id -> set of riders that got a successful accept
  const delivered = new Set();
  let maxLoad = 0;
  let done = false;

  const riders = actors.riders.map(async (r) => {
    const held = new Set();
    let lat = near.lat + (Math.random() - 0.5) * 0.02;
    let lng = near.lng + (Math.random() - 0.5) * 0.02;
    let lastPing = 0;
    while (!done) {
      if (Date.now() - lastPing >= 5000) {
        lat += (Math.random() - 0.5) * 0.0005;
        lng += (Math.random() - 0.5) * 0.0005;
        await call('POST', `/api/riders/${r.id}/location`, r.token, { lat, lng });
        lastPing = Date.now();
      }
      const { body } = await call('GET', `/api/riders/${r.id}/offers`, r.token);
      await Promise.all((body.offers || []).map(async (o) => {
        const a = await call('POST', `/api/riders/${r.id}/offers/${o.offer_id}/accept`, r.token);
        if (a.status !== 200) return;
        held.add(o.order_id);
        maxLoad = Math.max(maxLoad, held.size);
        if (!winners.has(o.order_id)) winners.set(o.order_id, new Set());
        winners.get(o.order_id).add(r.id);
      }));
      for (const id of [...held]) {
        await sleep(500);
        await call('POST', `/api/orders/${id}/status`, r.token, { status: 'PICKED_UP' });
        // Remove first: the server frees capacity as soon as it processes DELIVERED
        held.delete(id);
        const d = await call('POST', `/api/orders/${id}/status`, r.token, { status: 'DELIVERED' });
        if (d.status === 200) delivered.add(id);
      }
      await sleep(1000);
    }
  });

  await sleep(1000);
  const started = Date.now();
  for (let i = 0; i < ORDERS; i += 20) {
    await Promise.all(Array.from({ length: Math.min(20, ORDERS - i) }, async (_, j) => {
      const c = actors.customers[(i + j) % actors.customers.length];
      const rest = actors.restaurants[(i + j) % actors.restaurants.length];
      const order = (await call('POST', '/api/orders', c.token,
        { restaurant_id: rest.id, total: 250 }, { 'Idempotency-Key': crypto.randomUUID() })).body;
      await pay(order);
      await call('POST', `/api/orders/${order.id}/status`, rest.token, { status: 'ACCEPTED' });
      await call('POST', `/api/orders/${order.id}/status`, rest.token, { status: 'READY' });
    }));
  }
  while (delivered.size < ORDERS && Date.now() - started < 180000) await sleep(1000);
  done = true;
  await Promise.all(riders);

  const doubles = [...winners.values()].filter((s) => s.size > 1).length;
  console.log({ orders: ORDERS, assigned: winners.size, delivered: delivered.size,
    double_assignments: doubles, max_rider_load: maxLoad, seconds: Math.round((Date.now() - started) / 1000) });
  process.exit(doubles === 0 && maxLoad <= 2 && delivered.size === ORDERS ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(1); });
