import { PermissionBits, ResourceType } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';
import { createSiteSkillDeps } from './deps';

const CONFIG = { apiUrl: 'https://api.example.test', siteUrl: 'https://skills.example.test' };
const db = {
  findSiteSkillCopy: jest.fn(),
  upsertSiteSkillCopy: jest.fn(),
  findFeedSkillBySiteId: jest.fn(),
  setSkillState: jest.fn(),
  deleteSkill: jest.fn(),
};
const asReq = (r: unknown) => r as ServerRequest;

function build(over: Partial<Parameters<typeof createSiteSkillDeps>[0]> = {}) {
  const tokens = jest.fn().mockResolvedValue({ id_token: 'id-token-una', access_token: 'at' });
  const createTokenProvider = jest.fn().mockReturnValue(tokens);
  const checkPermission = jest.fn().mockResolvedValue(true);
  const grantSkillOwner = jest.fn().mockResolvedValue(undefined);
  const request = jest.fn().mockResolvedValue({ status: 200, data: [] });
  const createHttp = jest.fn(() => ({ request }));
  const deps = createSiteSkillDeps({
    config: CONFIG,
    db,
    checkPermission,
    grantSkillOwner,
    createTokenProvider,
    createHttp,
    ...over,
  });
  return {
    deps,
    tokens,
    createTokenProvider,
    checkPermission,
    grantSkillOwner,
    createHttp,
    request,
  };
}

describe('createSiteSkillDeps', () => {
  it('offers no site skills and makes no http client when the site is not configured', () => {
    const { deps, createHttp } = build({ config: null });
    expect(deps).toBeUndefined();
    expect(createHttp).not.toHaveBeenCalled();
  });

  it('acts as the signed-in person: calls carry the id token read from their own request', async () => {
    const { deps, tokens, createTokenProvider, request } = build();
    const res = {};
    const req = asReq({ user: { id: 'u1' }, res });

    await deps!.getClient(req).search('offers');

    expect(deps!.siteUrl).toBe(CONFIG.siteUrl);
    expect(createTokenProvider).toHaveBeenCalledWith({
      req,
      res,
      user: req.user,
      tokenPreference: 'id_token',
    });
    expect(tokens).toHaveBeenCalledWith({ forceRefresh: false });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringContaining(CONFIG.apiUrl),
        headers: { Authorization: 'Bearer id-token-una' },
      }),
    );
  });

  it('sends nothing when the session cannot supply an id token', async () => {
    const tokens = jest.fn().mockResolvedValue(null);
    const { deps, request } = build({ createTokenProvider: jest.fn().mockReturnValue(tokens) });

    const result = await deps!.getClient(asReq({ user: { id: 'u1' }, res: {} })).search('x');

    expect(result.ok).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it('reuses one http client across requests', () => {
    const { deps, createHttp } = build();
    deps!.getClient(asReq({ user: { id: 'u1' }, res: {} }));
    deps!.getClient(asReq({ user: { id: 'u2' }, res: {} }));
    expect(createHttp).toHaveBeenCalledTimes(1);
  });

  it('passes the database methods through to the copy deps', () => {
    expect(build().deps!.copy!.deps).toEqual(db);
  });

  it('grants the copy owner through the injected owner grant', async () => {
    const { deps, grantSkillOwner } = build();
    const params = { req: asReq({ user: { id: 'u1' } }), skillId: 'skill-1' };
    await deps!.copy!.grantOwner(params);
    expect(grantSkillOwner).toHaveBeenCalledWith(params);
  });

  it('checks VIEW on the skill for the signed-in person', async () => {
    const { deps, checkPermission } = build();
    await expect(
      deps!.copy!.canViewSkill({
        req: asReq({ user: { id: 'u1', role: 'USER' } }),
        skillId: 'skill-1',
      }),
    ).resolves.toBe(true);
    expect(checkPermission).toHaveBeenCalledWith({
      userId: 'u1',
      role: 'USER',
      resourceType: ResourceType.SKILL,
      resourceId: 'skill-1',
      requiredPermission: PermissionBits.VIEW,
    });
  });
});
