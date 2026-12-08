const { logger } = require('@librechat/data-schemas');

const DEFAULT_TIMEOUT_MS = 3000;
/** Concurrent pings per Mongo check; concurrent commands cannot share a pooled connection. */
const MONGO_PING_FANOUT = 3;

/** Rejects if `promise` has not settled within `ms`, so a dead connection cannot hang the probe. */
const withTimeout = (promise, ms) => {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no response within ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
};

/**
 * Round-trips commands through the app's own Mongoose connection, which is the pool that
 * serves requests. A fresh connection would not catch a pool stuck on a dead connection.
 * Several pings run at once so they land on different pooled connections.
 */
const checkMongo = (mongoose, timeoutMs) => async () => {
  if (mongoose.connection.readyState !== 1) {
    throw new Error(`connection state ${mongoose.connection.readyState}`);
  }
  const pings = Array.from({ length: MONGO_PING_FANOUT }, () =>
    withTimeout(mongoose.connection.db.command({ ping: 1 }), timeoutMs),
  );
  await Promise.all(pings);
};

/** Pings the ioredis client (sessions, rate limiters, stream jobs) and checks the Keyv client. */
const checkRedis = (getClients, timeoutMs) => async () => {
  const { ioredisClient, keyvRedisClient } = getClients();
  if (ioredisClient == null || ioredisClient.status !== 'ready') {
    throw new Error(`ioredis status ${ioredisClient?.status ?? 'missing'}`);
  }
  await withTimeout(ioredisClient.ping(), timeoutMs);

  if (keyvRedisClient == null) {
    throw new Error('keyv redis client missing');
  }
  /* A node-redis client has `isReady`; a cluster client only `isOpen`. */
  const keyvReady = 'isReady' in keyvRedisClient ? keyvRedisClient.isReady : keyvRedisClient.isOpen;
  if (keyvReady !== true) {
    throw new Error('keyv redis client not ready');
  }
  if (typeof keyvRedisClient.ping === 'function') {
    await withTimeout(keyvRedisClient.ping(), timeoutMs);
  }
};

/**
 * Independent probes, used only after the app's own check failed: they open a brand-new
 * connection, so they say whether the dependency itself answers, not whether the app's
 * connection to it works.
 */
const probeMongoDirect = (timeoutMs) => async () => {
  const { MongoClient } = require('mongodb');
  const client = new MongoClient(process.env.MONGO_URI, {
    maxPoolSize: 1,
    connectTimeoutMS: timeoutMs,
    serverSelectionTimeoutMS: timeoutMs,
    socketTimeoutMS: timeoutMs,
  });
  try {
    await withTimeout(client.connect(), timeoutMs);
    await withTimeout(client.db().command({ ping: 1 }), timeoutMs);
  } finally {
    await client.close().catch(() => undefined);
  }
};

const probeRedisDirect = (timeoutMs) => async () => {
  const Redis = require('ioredis');
  const client = new Redis(process.env.REDIS_URI, {
    lazyConnect: true,
    connectTimeout: timeoutMs,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
    retryStrategy: () => null,
  });
  /* Swallow connection errors; they surface through the rejected connect() or ping(). */
  client.on('error', () => undefined);
  try {
    await withTimeout(client.connect(), timeoutMs);
    await withTimeout(client.ping(), timeoutMs);
  } finally {
    client.disconnect();
  }
};

/**
 * Deep dependency check for liveness probes. `/health`, `/livez` and `/readyz` stay shallow;
 * this reports whether the app's connections to the dependencies it needs still work. It is
 * not gated on startup, so it fails until Mongo (and Redis when enabled) are connected.
 * Add new checks to the `checks` map.
 *
 * When the app's own check fails, an independent probe tests the dependency with a fresh
 * connection. If that fails too, the dependency is down, restarting the pod cannot help, and
 * the check reports `unreachable` and stays healthy, so an outage does not become a restart
 * loop. Only "the dependency answers but the app's connection does not" returns 503.
 *
 * `status` is `ok`, `degraded` (a dependency is unreachable; 200) or `fail` (503). Responses
 * carry check names and states only; failure reasons go to the log.
 *
 * @param {object} deps
 * @param {import('mongoose')} deps.mongoose
 * @param {boolean} deps.useRedis
 * @param {boolean} [deps.redisIsCluster] Cluster mode has no independent probe, so a failure stays a failure.
 * @param {() => { ioredisClient: any, keyvRedisClient: any }} deps.getRedisClients
 * @param {number} [deps.timeoutMs] Per-check deadline; keep it below the probe's timeoutSeconds.
 * @param {() => Promise<void>} [deps.probeMongo] Independent Mongo probe (defaults to a fresh MongoClient).
 * @param {() => Promise<void>} [deps.probeRedis] Independent Redis probe (defaults to a fresh ioredis client).
 */
const createHealthcHandler = ({
  mongoose,
  useRedis,
  redisIsCluster = false,
  getRedisClients,
  timeoutMs,
  probeMongo,
  probeRedis,
}) => {
  const deadline = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const checks = {
    mongo: {
      app: checkMongo(mongoose, deadline),
      direct: probeMongo ?? probeMongoDirect(deadline),
    },
  };
  if (useRedis) {
    checks.redis = {
      app: checkRedis(getRedisClients, deadline),
      direct: redisIsCluster ? null : (probeRedis ?? probeRedisDirect(deadline)),
    };
  }

  const run = async (name, { app, direct }) => {
    try {
      await app();
      return 'ok';
    } catch (appError) {
      const reason = appError?.message ?? appError;
      if (direct == null) {
        logger.warn(`[healthc] ${name} check failed: ${reason}`);
        return 'fail';
      }
      try {
        await withTimeout(direct(), deadline);
      } catch (directError) {
        logger.warn(
          `[healthc] ${name} unreachable, not failing liveness (app check: ${reason}; direct probe: ${directError?.message ?? directError})`,
        );
        return 'unreachable';
      }
      logger.warn(`[healthc] ${name} answers a fresh connection but the app's does not: ${reason}`);
      return 'fail';
    }
  };

  return async (_req, res) => {
    const names = Object.keys(checks);
    const states = await Promise.all(names.map((name) => run(name, checks[name])));

    const body = Object.fromEntries(names.map((name, i) => [name, states[i]]));
    const failed = states.includes('fail');
    let status = 'ok';
    if (failed) {
      status = 'fail';
    } else if (states.includes('unreachable')) {
      status = 'degraded';
    }
    res.status(failed ? 503 : 200).json({ status, checks: body });
  };
};

module.exports = { createHealthcHandler };
