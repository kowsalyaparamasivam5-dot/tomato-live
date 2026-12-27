// Integration tests. Start the server with EVAL_ENABLED=true, then: npm test
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');

const BASE = process.env.BASE_URL || 'http://localhost:3000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A new random spot per run, so riders from other runs do not interfere
const near = { lat: 10 + Math.random() * 10, lng: 75 + Math.random() * 10 };

async function call(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, {
    method, body: typeof body === 'string' ? body : body && JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
  });
  return { status: res.status, body: await res.json() };
}
const webhook = (order, secret = 'whsec_aiopen_r2_test', age = 0) => {
  const raw = JSON.stringify({ id: `evt_${order.id}`, type: 'payment.succeeded', data: { order_id: order.id, amount: order.total } });
  const t = Math.floor(Date.now() / 1000) - age;
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return call('POST', '/api/payments/webhook', null, raw, { 'X-Signature': `t=${t},v1=${v1}` });
};

test('order flow, security and dispatch race', async () => {
  const a = (await call('POST', '/api/eval/actors', null, { riders: 3, restaurants: 1, customers: 2, near, rider_capacity: 1 })).body;
  const [c, other] = a.customers;
  const rest = a.restaurants[0];
  const body = { restaurant_id: rest.id, total: 100 };

  // Parallel retries create exactly one order
  const made = await Promise.all(Array.from({ length: 10 }, () =>
    call('POST', '/api/orders', c.token, body, { 'Idempotency-Key': 'k1' })));
  assert.equal(new Set(made.map((m) => m.body.id)).size, 1);
  const order = made[0].body;
  const move = (status, token = rest.token) => call('POST', `/api/orders/${order.id}/status`, token, { status });

  assert.equal((await call('GET', `/api/orders/${order.id}`, other.token)).status, 404);
  assert.equal((await move('READY')).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await move('ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await webhook(order, 'forged')).status, 401);
  assert.equal((await webhook(order, undefined, 3600)).status, 401);
  assert.equal((await webhook(order)).body.duplicate, false);
  assert.equal((await webhook(order)).body.duplicate, true);
  assert.equal((await move('ACCEPTED')).status, 200);

  for (const r of a.riders) await call('POST', `/api/riders/${r.id}/location`, r.token, near);
  assert.equal((await move('READY')).status, 200);

  let offered;
  for (let i = 0; i < 30 && !offered; i++) {
    await sleep(200);
    for (const r of a.riders) {
      const o = (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers[0];
      if (o) offered = { r, o };
    }
  }
  assert.ok(offered, 'a rider should get an offer');
  const url = `/api/riders/${offered.r.id}/offers/${offered.o.offer_id}/accept`;
  const accepts = await Promise.all(Array.from({ length: 10 }, () => call('POST', url, offered.r.token)));
  assert.ok(accepts.every((x) => x.status === 200), 'retries by the winner are idempotent');
  assert.equal((await call('GET', `/api/orders/${order.id}`, c.token)).body.rider_id, offered.r.id);

  const help = await call('POST', '/api/support/ask', c.token, { question: 'where is my order?', order_id: order.id });
  assert.equal(help.body.status, 'READY');
  assert.equal((await call('POST', '/api/support/ask', other.token, { question: 'where?', order_id: order.id })).status, 404);
});

test('late accept is refused and the offer moves on', { timeout: 60000 }, async () => {
  const spot = { lat: near.lat + 1, lng: near.lng + 1 };
  const a = (await call('POST', '/api/eval/actors', null, { riders: 2, restaurants: 1, customers: 1, near: spot })).body;
  const c = a.customers[0];
  const rest = a.restaurants[0];
  for (const r of a.riders) await call('POST', `/api/riders/${r.id}/location`, r.token, spot);
  const order = (await call('POST', '/api/orders', c.token, { restaurant_id: rest.id, total: 50 }, { 'Idempotency-Key': 'late' })).body;
  await webhook(order);
  for (const status of ['ACCEPTED', 'READY']) await call('POST', `/api/orders/${order.id}/status`, rest.token, { status });

  const find = async () => {
    for (const r of a.riders) {
      const o = (await call('GET', `/api/riders/${r.id}/offers`, r.token)).body.offers[0];
      if (o) return { r, o };
    }
  };
  await sleep(1500);
  const first = await find();
  await sleep(33000);
  const late = await call('POST', `/api/riders/${first.r.id}/offers/${first.o.offer_id}/accept`, first.r.token);
  assert.equal(late.body.error.code, 'OFFER_EXPIRED');
  const second = await find();
  assert.ok(second && second.r.id !== first.r.id, 'next rider gets the offer');
});
