const { createHealthcHandler } = require('./healthc');

jest.mock(
  '@librechat/data-schemas',
  () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }),
  { virtual: true },
);

const never = () => new Promise(() => {});

const makeRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const makeMongoose = ({
  readyState = 1,
  command = jest.fn().mockResolvedValue({ ok: 1 }),
} = {}) => ({
  connection: { readyState, db: { command } },
});

const healthyRedis = () => ({
  ioredisClient: { status: 'ready', ping: jest.fn().mockResolvedValue('PONG') },
  keyvRedisClient: { isReady: true, ping: jest.fn().mockResolvedValue('PONG') },
});

/** Independent probes default to "dependency answers", i.e. the app's connection is the suspect. */
const run = async (deps) => {
  const res = makeRes();
  await createHealthcHandler({
    timeoutMs: 50,
    useRedis: false,
    getRedisClients: healthyRedis,
    probeMongo: jest.fn().mockResolvedValue(undefined),
    probeRedis: jest.fn().mockResolvedValue(undefined),
    ...deps,
  })({}, res);
  return { code: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
};

describe('/healthc', () => {
  describe('healthy', () => {
    it('returns 200 when Mongo answers and Redis is disabled', async () => {
      const { code, body } = await run({ mongoose: makeMongoose() });
      expect(code).toBe(200);
      expect(body).toEqual({ status: 'ok', checks: { mongo: 'ok' } });
    });

    it('returns 200 when Mongo and Redis both answer', async () => {
      const { code, body } = await run({ mongoose: makeMongoose(), useRedis: true });
      expect(code).toBe(200);
      expect(body.checks).toEqual({ mongo: 'ok', redis: 'ok' });
    });

    it('does not run independent probes when the app checks pass', async () => {
      const probeMongo = jest.fn();
      const probeRedis = jest.fn();
      await run({ mongoose: makeMongoose(), useRedis: true, probeMongo, probeRedis });
      expect(probeMongo).not.toHaveBeenCalled();
      expect(probeRedis).not.toHaveBeenCalled();
    });

    it('does not touch Redis when it is disabled', async () => {
      const getRedisClients = jest.fn(healthyRedis);
      await run({ mongoose: makeMongoose(), useRedis: false, getRedisClients });
      expect(getRedisClients).not.toHaveBeenCalled();
    });

    it('pings Mongo over several concurrent commands', async () => {
      const command = jest.fn().mockResolvedValue({ ok: 1 });
      await run({ mongoose: makeMongoose({ command }) });
      expect(command.mock.calls.length).toBeGreaterThan(1);
    });
  });

  describe("the app's connection is broken but the dependency answers (restart helps)", () => {
    it('returns 503 when Mongoose is not connected', async () => {
      const { code, body } = await run({ mongoose: makeMongoose({ readyState: 0 }) });
      expect(code).toBe(503);
      expect(body).toEqual({ status: 'fail', checks: { mongo: 'fail' } });
    });

    it('returns 503 when the Mongo command errors on a closed connection', async () => {
      const command = jest.fn().mockRejectedValue(new Error('connection 4506 closed'));
      const { code, body } = await run({ mongoose: makeMongoose({ command }) });
      expect(code).toBe(503);
      expect(body.checks.mongo).toBe('fail');
    });

    it('returns 503 when the Mongo command never answers', async () => {
      const { code } = await run({ mongoose: makeMongoose({ command: jest.fn(never) }) });
      expect(code).toBe(503);
    });

    it('returns 503 when only one of the concurrent pings hits a dead connection', async () => {
      const command = jest
        .fn()
        .mockResolvedValueOnce({ ok: 1 })
        .mockRejectedValueOnce(new Error('connection 4506 closed'))
        .mockResolvedValue({ ok: 1 });
      const { code } = await run({ mongoose: makeMongoose({ command }) });
      expect(code).toBe(503);
    });

    it('returns 503 and names only Redis when Redis is down for the app but Mongo is fine', async () => {
      const getRedisClients = () => ({ ...healthyRedis(), ioredisClient: { status: 'end' } });
      const { code, body } = await run({
        mongoose: makeMongoose(),
        useRedis: true,
        getRedisClients,
      });
      expect(code).toBe(503);
      expect(body.checks).toEqual({ mongo: 'ok', redis: 'fail' });
    });

    it('returns 503 when the ioredis ping never answers', async () => {
      const getRedisClients = () => ({
        ...healthyRedis(),
        ioredisClient: { status: 'ready', ping: jest.fn(never) },
      });
      const { code } = await run({ mongoose: makeMongoose(), useRedis: true, getRedisClients });
      expect(code).toBe(503);
    });

    it('returns 503 when the Keyv client is not ready', async () => {
      const getRedisClients = () => ({ ...healthyRedis(), keyvRedisClient: { isReady: false } });
      const { code } = await run({ mongoose: makeMongoose(), useRedis: true, getRedisClients });
      expect(code).toBe(503);
    });

    it('returns 503 when the Keyv ping never answers', async () => {
      const getRedisClients = () => ({
        ...healthyRedis(),
        keyvRedisClient: { isReady: true, ping: jest.fn(never) },
      });
      const { code } = await run({ mongoose: makeMongoose(), useRedis: true, getRedisClients });
      expect(code).toBe(503);
    });

    it('returns 503 when the Keyv client is missing', async () => {
      const getRedisClients = () => ({ ...healthyRedis(), keyvRedisClient: null });
      const { code } = await run({ mongoose: makeMongoose(), useRedis: true, getRedisClients });
      expect(code).toBe(503);
    });
  });

  describe('Keyv client shapes', () => {
    it('accepts a cluster client that exposes only isOpen', async () => {
      const getRedisClients = () => ({ ...healthyRedis(), keyvRedisClient: { isOpen: true } });
      const { code } = await run({ mongoose: makeMongoose(), useRedis: true, getRedisClients });
      expect(code).toBe(200);
    });

    it('rejects a cluster client whose isOpen is false', async () => {
      const getRedisClients = () => ({ ...healthyRedis(), keyvRedisClient: { isOpen: false } });
      const { code } = await run({ mongoose: makeMongoose(), useRedis: true, getRedisClients });
      expect(code).toBe(503);
    });
  });

  describe('a dependency outage (restart cannot help)', () => {
    it('stays 200 and reports degraded when Mongo is down for everyone', async () => {
      const command = jest.fn().mockRejectedValue(new Error('connection 4506 closed'));
      const probeMongo = jest.fn().mockRejectedValue(new Error('server selection timed out'));
      const { code, body } = await run({ mongoose: makeMongoose({ command }), probeMongo });
      expect(code).toBe(200);
      expect(body).toEqual({ status: 'degraded', checks: { mongo: 'unreachable' } });
    });

    it('stays 200 when Mongo is down and Mongoose is disconnected', async () => {
      const probeMongo = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      const { code, body } = await run({ mongoose: makeMongoose({ readyState: 0 }), probeMongo });
      expect(code).toBe(200);
      expect(body.status).toBe('degraded');
    });

    it('stays 200 when the independent probe hangs', async () => {
      const { code, body } = await run({
        mongoose: makeMongoose({ readyState: 0 }),
        probeMongo: jest.fn(never),
        timeoutMs: 20,
      });
      expect(code).toBe(200);
      expect(body.checks.mongo).toBe('unreachable');
    });

    it('stays 200 and reports degraded when Redis is down for everyone', async () => {
      const getRedisClients = () => ({
        ...healthyRedis(),
        ioredisClient: { status: 'reconnecting' },
      });
      const probeRedis = jest.fn().mockRejectedValue(new Error('ECONNREFUSED'));
      const { code, body } = await run({
        mongoose: makeMongoose(),
        useRedis: true,
        getRedisClients,
        probeRedis,
      });
      expect(code).toBe(200);
      expect(body.checks).toEqual({ mongo: 'ok', redis: 'unreachable' });
    });

    it('still returns 503 when Redis is unreachable but Mongo has a broken app connection', async () => {
      const command = jest.fn().mockRejectedValue(new Error('connection 4506 closed'));
      const getRedisClients = () => ({ ...healthyRedis(), ioredisClient: { status: 'end' } });
      const { code, body } = await run({
        mongoose: makeMongoose({ command }),
        useRedis: true,
        getRedisClients,
        probeRedis: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')),
      });
      expect(code).toBe(503);
      expect(body.checks).toEqual({ mongo: 'fail', redis: 'unreachable' });
    });

    it('fails a down Redis in cluster mode, which has no independent probe', async () => {
      const getRedisClients = () => ({ ...healthyRedis(), ioredisClient: { status: 'end' } });
      const probeRedis = jest.fn();
      const { code, body } = await run({
        mongoose: makeMongoose(),
        useRedis: true,
        redisIsCluster: true,
        getRedisClients,
        probeRedis,
      });
      expect(code).toBe(503);
      expect(body.checks.redis).toBe('fail');
      expect(probeRedis).not.toHaveBeenCalled();
    });
  });
});
