const sec = [{ bearer: [] }];
const json = (properties, required = Object.keys(properties)) =>
  ({ content: { 'application/json': { schema: { type: 'object', properties, required } } } });
const s = { type: 'string' };
const n = { type: 'number' };
const point = { type: 'object', properties: { lat: n, lng: n } };
const path = (name) => ({ in: 'path', name, required: true, schema: s });
const op = (tag, summary, { body, params = [], open } = {}) => ({
  tags: [tag], summary, parameters: params, ...(body && { requestBody: body }), ...(!open && { security: sec }),
  responses: { 200: { description: 'Success' }, 400: { description: 'Invalid input' },
    401: { description: 'Not authenticated' }, 409: { description: 'Conflict' } },
});

module.exports = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live', version: '1.0.0', description: 'Errors: {"error":{"code","message","details"}}' },
  components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  paths: {
    '/api/auth/register': { post: op('auth', 'Register', { open: true, body: json({ role: s, name: s, email: s, password: s, lat: n, lng: n }, ['role', 'name', 'email', 'password']) }) },
    '/api/auth/login': { post: op('auth', 'Login', { open: true, body: json({ email: s, password: s }) }) },
    '/api/orders': { post: op('orders', 'Create order (customer)', {
      params: [{ in: 'header', name: 'Idempotency-Key', required: true, schema: s }],
      body: json({ restaurant_id: s, items: { type: 'array', items: { type: 'object' } }, total: n, drop: point }, ['restaurant_id']) }) },
    '/api/orders/{id}': { get: op('orders', 'Get order', { params: [path('id')] }) },
    '/api/orders/{id}/status': { post: op('orders', 'Change status', { params: [path('id')], body: json({ status: s }) }) },
    '/api/orders/{id}/track': { get: op('tracking', 'SSE stream: snapshot, status, payment, rider_assigned, location', { params: [path('id')] }) },
    '/api/riders/{id}/location': { post: op('riders', 'Location ping', { params: [path('id')], body: json({ lat: n, lng: n }) }) },
    '/api/riders/{id}/offers': { get: op('riders', 'Open offers', { params: [path('id')] }) },
    '/api/riders/{id}/offers/{offerId}/accept': { post: op('riders', 'Accept offer', { params: [path('id'), path('offerId')] }) },
    '/api/payments/webhook': { post: op('payments', 'Signed payment webhook (X-Signature)', { open: true, body: json({ id: s, type: s, data: { type: 'object' } }) }) },
    '/api/support/ask': { post: op('support', 'Ask about an order', { body: json({ question: s, order_id: s }, ['question']) }) },
    '/api/eval/actors': { post: op('eval', 'Test actors (EVAL_ENABLED=true only)', { open: true, body: json({ riders: n, restaurants: n, customers: n, near: point, rider_capacity: n }, ['near']) }) },
  },
};
