const { PrincipalType } = require('librechat-data-provider');

describe('Config/access', () => {
  it('uses only db methods that exist', () => {
    const db = jest.requireActual('~/models');
    for (const name of ['getUserPrincipals', 'findGroupById', 'getUserById']) {
      expect(typeof db[name]).toBe('function');
    }
  });

  it('resolves group names from the group principals', async () => {
    jest.resetModules();
    jest.doMock('~/models', () => ({
      getUserPrincipals: jest
        .fn()
        .mockResolvedValue([
          { principalType: PrincipalType.USER, principalId: 'u1' },
          { principalType: PrincipalType.GROUP, principalId: 'g1' },
          { principalType: PrincipalType.GROUP, principalId: 'gone' },
          { principalType: PrincipalType.PUBLIC },
        ]),
      findGroupById: jest.fn(async (id) => (id === 'g1' ? { name: 'Fjármálasvið' } : null)),
      getUserById: jest.fn(),
    }));
    jest.doMock('./app', () => ({ getAppConfig: jest.fn() }));
    const { getUserGroups } = require('./access');
    await expect(getUserGroups('u1')).resolves.toEqual([{ name: 'Fjármálasvið' }]);
  });
});
