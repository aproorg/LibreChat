const { createHealthcHandler } = require('./healthc');

jest.mock(
  '@librechat/data-schemas',
  () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }),
  { virtual: true },
);

const makeRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

const makeMongoose = ({ readyState = 1, command = jest.fn().mockResolvedValue({ ok: 1 }) } = {}) => ({
  connection: { readyState, db: { command } },
});

const healthyRedis = () => ({
  ioredisClient: { status: 'ready', ping: jest.fn().mockResolvedValue('PONG') },
  keyvRedisClient: { isReady: true },
});

const run = async (deps) => {
  const res = makeRes();
  await createHealthcHandler({ timeoutMs: 50, useRedis: false, getRedisClients: healthyRedis, ...deps })({}, res);
  return { code: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
};

describe('/healthc', () => {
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

  it('returns 503 when Mongoose is not connected', async () => {
    const { code, body } = await run({ mongoose: makeMongoose({ readyState: 0 }) });
    expect(code).toBe(503);
    expect(body.checks.mongo).toBe('fail');
  });

  it('returns 503 when the Mongo command errors on a closed connection', async () => {
    const command = jest.fn().mockRejectedValue(new Error('connection 4506 closed'));
    const { code, body } = await run({ mongoose: makeMongoose({ command }) });
    expect(code).toBe(503);
    expect(body.checks.mongo).toBe('fail');
  });

  it('returns 503 when the Mongo command never answers', async () => {
    const command = jest.fn(() => new Promise(() => {}));
    const { code, body } = await run({ mongoose: makeMongoose({ command }) });
    expect(code).toBe(503);
    expect(body.checks.mongo).toBe('fail');
  });

  it('returns 503 and names only Redis when Redis is down but Mongo is up', async () => {
    const getRedisClients = () => ({
      ioredisClient: { status: 'reconnecting', ping: jest.fn() },
      keyvRedisClient: { isReady: true },
    });
    const { code, body } = await run({ mongoose: makeMongoose(), useRedis: true, getRedisClients });
    expect(code).toBe(503);
    expect(body.checks).toEqual({ mongo: 'ok', redis: 'fail' });
  });

  it('returns 503 when the Redis ping never answers', async () => {
    const getRedisClients = () => ({
      ioredisClient: { status: 'ready', ping: jest.fn(() => new Promise(() => {})) },
      keyvRedisClient: { isReady: true },
    });
    const { code } = await run({ mongoose: makeMongoose(), useRedis: true, getRedisClients });
    expect(code).toBe(503);
  });

  it('returns 503 when the Keyv Redis client is not ready', async () => {
    const getRedisClients = () => ({
      ...healthyRedis(),
      keyvRedisClient: { isReady: false },
    });
    const { code } = await run({ mongoose: makeMongoose(), useRedis: true, getRedisClients });
    expect(code).toBe(503);
  });

  it('does not touch Redis when it is disabled', async () => {
    const getRedisClients = jest.fn(healthyRedis);
    await run({ mongoose: makeMongoose(), useRedis: false, getRedisClients });
    expect(getRedisClients).not.toHaveBeenCalled();
  });
});
