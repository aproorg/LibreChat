const { logger } = require('@librechat/data-schemas');

const DEFAULT_TIMEOUT_MS = 3000;

/** Rejects if `promise` has not settled within `ms`, so a dead connection cannot hang the probe. */
const withTimeout = (promise, ms) => {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no response within ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
};

/**
 * Round-trips a command through the app's own Mongoose connection, which is the pool that
 * serves requests. A fresh connection would not catch a pool stuck on a dead connection.
 */
const checkMongo = (mongoose, timeoutMs) => async () => {
  if (mongoose.connection.readyState !== 1) {
    throw new Error(`connection state ${mongoose.connection.readyState}`);
  }
  await withTimeout(mongoose.connection.db.command({ ping: 1 }), timeoutMs);
};

/** Pings the ioredis client (sessions, rate limiters, stream jobs) and checks the Keyv client is ready. */
const checkRedis = (getClients, timeoutMs) => async () => {
  const { ioredisClient, keyvRedisClient } = getClients();
  if (ioredisClient == null || ioredisClient.status !== 'ready') {
    throw new Error(`ioredis status ${ioredisClient?.status ?? 'missing'}`);
  }
  await withTimeout(ioredisClient.ping(), timeoutMs);
  if (keyvRedisClient != null && keyvRedisClient.isReady === false) {
    throw new Error('keyv redis client not ready');
  }
};

/**
 * Deep dependency check for liveness probes. `/health`, `/livez` and `/readyz` stay shallow;
 * this reports whether the dependencies a running pod needs still answer. It is not gated on
 * startup, so it fails until Mongo (and Redis when enabled) are connected. Add new checks to the map.
 *
 * Responses carry check names and ok/fail only. Failure reasons go to the log.
 *
 * @param {object} deps
 * @param {import('mongoose')} deps.mongoose
 * @param {boolean} deps.useRedis
 * @param {() => { ioredisClient: any, keyvRedisClient: any }} deps.getRedisClients
 * @param {number} [deps.timeoutMs] Per-check deadline; keep it below the probe's timeoutSeconds.
 */
const createHealthcHandler = ({ mongoose, useRedis, getRedisClients, timeoutMs }) => {
  const deadline = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const checks = { mongo: checkMongo(mongoose, deadline) };
  if (useRedis) {
    checks.redis = checkRedis(getRedisClients, deadline);
  }

  return async (_req, res) => {
    const names = Object.keys(checks);
    const results = await Promise.allSettled(names.map((name) => checks[name]()));

    const body = {};
    results.forEach((result, i) => {
      body[names[i]] = result.status === 'fulfilled' ? 'ok' : 'fail';
      if (result.status === 'rejected') {
        logger.warn(`[healthc] ${names[i]} check failed: ${result.reason?.message ?? result.reason}`);
      }
    });

    const healthy = results.every((result) => result.status === 'fulfilled');
    res.status(healthy ? 200 : 503).json({ status: healthy ? 'ok' : 'fail', checks: body });
  };
};

module.exports = { createHealthcHandler };
