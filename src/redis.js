const Redis = require('ioredis');
const { redisUrl } = require('./config');

// BullMQ requires maxRetriesPerRequest: null on its connections
const connect = () => {
  const r = new Redis(redisUrl, { maxRetriesPerRequest: null });
  r.on('error', (e) => console.error('redis error', e.message));
  return r;
};

module.exports = { redis: connect(), connect };
