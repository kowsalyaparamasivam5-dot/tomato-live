const { EventEmitter } = require('events');
const { redis, connect } = require('./redis');

// Redis pub/sub so tracking keeps working with more than one server instance
const bus = new EventEmitter().setMaxListeners(0);
const sub = connect();
sub.psubscribe('order:*').catch((e) => console.error(e.message));
sub.on('pmessage', (_p, channel, message) => bus.emit(channel, JSON.parse(message)));

const publish = (orderId, event, data) =>
  redis.publish(`order:${orderId}`, JSON.stringify({ event, data })).catch((e) => console.error(e.message));

const subscribe = (orderId, fn) => {
  bus.on(`order:${orderId}`, fn);
  return () => bus.off(`order:${orderId}`, fn);
};

module.exports = { publish, subscribe };
