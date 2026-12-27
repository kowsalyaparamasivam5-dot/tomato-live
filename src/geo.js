const { redis } = require('./redis');
const { offlineAfterSec, riderSpeedKmh } = require('./config');

const GEO = 'riders:geo';
const SEEN = 'riders:seen';

// One round trip, no database write: this is the hot path
async function savePing(riderId, lat, lng) {
  await redis.multi().geoadd(GEO, lng, lat, riderId).zadd(SEEN, Date.now(), riderId).exec();
}

async function position(riderId) {
  const [seen, pos] = await Promise.all([redis.zscore(SEEN, riderId), redis.geopos(GEO, riderId)]);
  if (!pos[0]) return null;
  return {
    lat: Number(pos[0][1]),
    lng: Number(pos[0][0]),
    online: Number(seen) >= Date.now() - offlineAfterSec * 1000,
  };
}

// Online rider ids, nearest first
async function nearestOnline(lat, lng, radiusKm) {
  const ids = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC');
  if (!ids.length) return [];
  const seen = await redis.zmscore(SEEN, ...ids);
  const cutoff = Date.now() - offlineAfterSec * 1000;
  return ids.filter((_, i) => Number(seen[i]) >= cutoff);
}

async function sweepOffline() {
  const stale = await redis.zrangebyscore(SEEN, '-inf', `(${Date.now() - offlineAfterSec * 1000}`);
  if (stale.length) await redis.multi().zrem(GEO, ...stale).zrem(SEEN, ...stale).exec();
}

function distanceKm(a, b) {
  const rad = (d) => (d * Math.PI) / 180;
  const x = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
}

const travelSec = (a, b) => Math.round((distanceKm(a, b) / riderSpeedKmh) * 3600);

module.exports = { savePing, position, nearestOnline, sweepOffline, distanceKm, travelSec };
