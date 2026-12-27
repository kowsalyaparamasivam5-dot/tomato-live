const { z } = require('zod');

class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

const h = (fn) => (req, res, next) => fn(req, res, next).catch(next);

const parse = (schema, data) => {
  const r = schema.safeParse(data);
  if (!r.success) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Invalid input',
      r.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })));
  }
  return r.data;
};

const uuid = (value, name = 'id') => {
  if (!z.string().uuid().safeParse(value).success) throw new AppError(404, 'NOT_FOUND', `${name} not found`);
  return value;
};

// Every error leaves the API in this one shape
function errorHandler(err, req, res, _next) {
  let e = err;
  if (err.type === 'entity.parse.failed') e = new AppError(400, 'INVALID_JSON', 'Body is not valid JSON');
  else if (err.type === 'entity.too.large') e = new AppError(413, 'TOO_LARGE', 'Body is too large');
  if (!(e instanceof AppError)) {
    console.error(err);
    e = new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
  }
  res.status(e.status).json({ error: { code: e.code, message: e.message, details: e.details } });
}

module.exports = { AppError, h, parse, uuid, errorHandler };
