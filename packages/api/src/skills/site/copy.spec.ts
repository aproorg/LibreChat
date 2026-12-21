import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import {
  ResourceType,
  PrincipalType,
  PermissionBits,
  AUTH_USER_DOC_BY_ID_PREFIX,
} from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { SiteSkillCopyDeps } from './copy';
import { activateSiteSkill, refreshSiteSkillCopy } from './copy';
import { createSkillsSiteClient } from './client';

const SITE = 'https://skills.example.test/';
const SKILL_MD = '---\nname: offers\ndescription: Use for offers\n---\nBody\n';
const site = (over: Record<string, unknown> = {}) => ({
  id: 'u1~offers',
  name: 'offers',
  description: 'Use for offers',
  ownerId: 'u1',
  ownerDisplayName: 'Una',
  sharing: { level: 'private' },
  updatedAt: '2026-12-01T00:00:00Z',
  files: [
    { path: 'SKILL.md', content: SKILL_MD, binary: false },
    { path: 'a/b.txt', content: 'x', binary: false },
  ],
  ...over,
});

const cache = { get: jest.fn(), set: jest.fn(), delete: jest.fn() };
let mongoServer: MongoMemoryServer;
let methods: AllMethods;
const userId = new Types.ObjectId();

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  process.env.AUTH_USER_CACHE_MODE = 'on';
  methods = createMethods(mongoose, { getCache: (() => cache) as never });
  await mongoose.models.Skill.init();
});
afterAll(async () => {
  delete process.env.AUTH_USER_CACHE_MODE;
  await mongoose.disconnect();
  await mongoServer.stop();
});
beforeEach(async () => {
  cache.get.mockReset().mockResolvedValue(undefined);
  cache.set.mockReset().mockResolvedValue(true);
  cache.delete.mockReset().mockResolvedValue(true);
  await mongoose.connection.dropDatabase();
  await mongoose.models.Skill.init();
  await mongoose.models.User.create({
    _id: userId,
    email: 'una@example.test',
    name: 'Una',
    username: 'una',
    provider: 'local',
  });
});

function setup(read: { status: number; data?: unknown }, canView = true) {
  const request = jest.fn(async () => read);
  const client = createSkillsSiteClient({
    apiUrl: 'https://api.example.test',
    getIdToken: async () => 'tok',
    http: { request } as never,
  });
  const deps: SiteSkillCopyDeps = {
    findSiteSkillCopy: methods.findSiteSkillCopy,
    upsertSiteSkillCopy: methods.upsertSiteSkillCopy,
    findFeedSkillBySiteId: methods.findFeedSkillBySiteId,
    setSkillState: methods.setSkillState,
    grantOwner: jest.fn(async (skillId: string) =>
      methods.grantPermission(
        PrincipalType.USER,
        userId,
        ResourceType.SKILL,
        new Types.ObjectId(skillId),
        PermissionBits.VIEW,
        userId,
      ),
    ),
    deleteSkill: methods.deleteSkill,
  };
  const run = async (args: unknown = { id: 'u1~offers', name: 'offers', on: true }) =>
    JSON.parse(
      await activateSiteSkill({
        args,
        client,
        siteUrl: SITE,
        userId: userId.toString(),
        canView: async () => canView,
        deps,
      }),
    );
  return { run, request, deps, client };
}

const states = async () => {
  const user = (await mongoose.models.User.findById(userId).lean()) as {
    skillStates?: Record<string, boolean>;
  };
  return { ...user.skillStates };
};
/** A deleted skill stays as a tombstone (`deletingAt`) until cleanup; it is not a live copy. */
const copies = () =>
  mongoose.models.Skill.find({ source: 'site', deletingAt: { $exists: false } }).lean();

describe('activateSiteSkill', () => {
  // wrong version caught: storing the copy but never flipping skillStates, or flipping it without updateUser (stale auth cache)
  it('stores one copy and turns it on for the person (FR-12)', async () => {
    const { run } = setup({ status: 200, data: site() });
    const result = await run();
    const [copy] = await copies();
    expect(result).toMatchObject({ ok: true, skill: { id: 'u1~offers', name: 'offers' } });
    expect(await states()).toEqual({ [String(copy._id)]: true });
    expect(cache.delete).toHaveBeenCalledWith(`${AUTH_USER_DOC_BY_ID_PREFIX}:${userId}`);
  });

  // wrong version caught: a copy nobody owns is outside the ACL lookup, so it never loads
  it('grants the person access to the copy so the run can resolve it', async () => {
    const { run, deps } = setup({ status: 200, data: site() });
    await run();
    const [copy] = await copies();
    expect(deps.grantOwner).toHaveBeenCalledWith(String(copy._id));
    const accessible = await methods.findAccessibleResources(
      [{ principalType: PrincipalType.USER, principalId: userId }],
      ResourceType.SKILL,
      PermissionBits.VIEW,
    );
    expect(accessible.map(String)).toContain(String(copy._id));
  });

  // wrong version caught: a failed grant leaving an unreachable copy behind
  it('removes a new copy and rethrows when the owner grant fails', async () => {
    const { run, deps } = setup({ status: 200, data: site() });
    (deps.grantOwner as jest.Mock).mockRejectedValueOnce(new Error('acl down'));
    await expect(run()).rejects.toThrow('acl down');
    expect(await copies()).toHaveLength(0);
  });

  // wrong version caught: insert-per-call
  it('reuses the copy when turned on twice (FR-17)', async () => {
    const { run } = setup({ status: 200, data: site() });
    await run();
    await run();
    expect(await copies()).toHaveLength(1);
  });

  // wrong version caught: upserting on every use
  it('does not rewrite the copy when the site has not changed', async () => {
    const { run } = setup({ status: 200, data: site() });
    await run();
    await run();
    expect((await copies())[0].version).toBe(1);
  });

  // wrong version caught: comparing with > only, or never refreshing
  it('refreshes the copy when the site updatedAt differs (FR-15)', async () => {
    await setup({ status: 200, data: site() }).run();
    await setup({
      status: 200,
      data: site({ updatedAt: '2026-12-02T00:00:00Z', description: 'Newer' }),
    }).run();
    const rows = await copies();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ description: 'Newer', version: 2 });
  });

  // wrong version caught: always copying
  it('reuses the company-feed skill that carries the site id instead of copying (FR-17)', async () => {
    const feed = await mongoose.models.Skill.create({
      name: 'offers',
      description: 'Use for offers',
      body: SKILL_MD,
      author: new Types.ObjectId(),
      authorName: 'Feed',
      source: 'github',
      sourceMetadata: { siteSkillId: 'u1~offers' },
    });
    const { run } = setup({ status: 200, data: site() });
    expect((await run()).ok).toBe(true);
    expect(await copies()).toHaveLength(0);
    expect(await states()).toEqual({ [String(feed._id)]: true });
  });

  // wrong version caught: reusing a feed skill the person cannot see
  it('makes a copy when the feed skill is not visible to the person', async () => {
    await mongoose.models.Skill.create({
      name: 'offers',
      description: 'd',
      body: SKILL_MD,
      author: new Types.ObjectId(),
      authorName: 'Feed',
      source: 'github',
      sourceMetadata: { siteSkillId: 'u1~offers' },
    });
    await setup({ status: 200, data: site() }, false).run();
    expect(await copies()).toHaveLength(1);
  });

  // wrong version caught: skipping the identity check
  it('refuses a name that is not the id name and writes nothing', async () => {
    const result = await setup({ status: 200, data: site() }).run({
      id: 'u1~offers',
      name: 'other',
      on: true,
    });
    expect(result).toMatchObject({ ok: false, code: 'name_mismatch' });
    expect(await copies()).toHaveLength(0);
    expect(await states()).toEqual({});
  });

  // wrong version caught: swallowing the site error
  it('answers the site failure code and writes nothing when the site refuses', async () => {
    const result = await setup({ status: 404 }).run();
    expect(result).toMatchObject({ ok: false, code: 'not_found' });
    expect(await copies()).toHaveLength(0);
  });

  it('answers bad_request for arguments without a name, without calling the site', async () => {
    const { run, request } = setup({ status: 200, data: site() });
    expect(await run({ id: 'u1~offers', on: true })).toMatchObject({
      ok: false,
      code: 'bad_request',
    });
    expect(request).not.toHaveBeenCalled();
  });

  // wrong version caught: letting E11000 escape, or mapping every error to name_taken_chat
  it('answers name_taken_chat with a hint when the person already has a chat skill of that name', async () => {
    await mongoose.models.Skill.create({
      name: 'offers',
      description: 'mine',
      body: 'x',
      author: userId,
      authorName: 'Una',
    });
    const result = await setup({ status: 200, data: site() }).run();
    expect(result).toMatchObject({ ok: false, code: 'name_taken_chat' });
    expect(result.hint).toEqual(expect.stringContaining('Rename'));
    expect(await copies()).toHaveLength(0);
    expect(await states()).toEqual({});
  });

  // wrong version caught: replacing the whole map with only the new entry
  it('keeps other skill states when turning one on', async () => {
    await mongoose.models.User.updateOne({ _id: userId }, { $set: { 'skillStates.abc': false } });
    await setup({ status: 200, data: site() }).run();
    expect(await states()).toMatchObject({ abc: false });
  });

  // wrong version caught: off that deletes the copy, or that flips the wrong key
  it('turns a skill off and leaves the copy (FR-12)', async () => {
    const { run } = setup({ status: 200, data: site() });
    await run();
    const result = await run({ id: 'u1~offers', name: 'offers', on: false });
    const [copy] = await copies();
    expect(result).toMatchObject({ ok: true, skill: { id: 'u1~offers', active: false } });
    expect(await states()).toEqual({ [String(copy._id)]: false });
    expect(await copies()).toHaveLength(1);
  });

  // wrong version caught: turning off only one of the skills the person has for the site id
  it('turns off both their copy and the visible feed skill for the site id', async () => {
    const { run } = setup({ status: 200, data: site() });
    await run();
    const [copy] = await copies();
    const feed = await mongoose.models.Skill.create({
      name: 'offers-feed',
      description: 'd',
      body: SKILL_MD,
      author: new Types.ObjectId(),
      authorName: 'Feed',
      source: 'github',
      sourceMetadata: { siteSkillId: 'u1~offers' },
    });
    await mongoose.models.User.updateOne(
      { _id: userId },
      { $set: { [`skillStates.${feed._id}`]: true } },
    );
    await run({ id: 'u1~offers', name: 'offers', on: false });
    expect(await states()).toEqual({ [String(copy._id)]: false, [String(feed._id)]: false });
  });

  // wrong version caught: a missing user reported as a full skill list
  it('throws for a user that does not exist instead of answering skill_states_full', async () => {
    await mongoose.models.User.deleteOne({ _id: userId });
    await expect(setup({ status: 200, data: site() }).run()).rejects.toThrow();
  });

  // wrong version caught: off that makes a copy just to turn it off
  it('answers ok and makes no copy when turning off a skill that was never turned on', async () => {
    const { run, request } = setup({ status: 200, data: site() });
    const result = await run({ id: 'u1~offers', name: 'offers', on: false });
    expect(result).toMatchObject({ ok: true, skill: { active: false } });
    expect(await copies()).toHaveLength(0);
    expect(await states()).toEqual({});
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects arguments without on', async () => {
    const { run } = setup({ status: 200, data: site() });
    expect(await run({ id: 'u1~offers', name: 'offers' })).toMatchObject({ code: 'bad_request' });
  });

  // wrong version caught: read-modify-write of the whole map losing a concurrent key
  it('keeps both keys when two different skills are turned on at once', async () => {
    const other = site({ id: 'u1~other', name: 'other' });
    const a = setup({ status: 200, data: site() });
    const b = setup({ status: 200, data: other });
    await Promise.all([a.run(), b.run({ id: 'u1~other', name: 'other', on: true })]);
    expect(Object.keys(await states())).toHaveLength(2);
  });

  // wrong version caught: cap ignored on the single-key path
  it('answers skill_states_full instead of growing past the cap', async () => {
    const full = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`k${i}`, true] as const),
    );
    await mongoose.models.User.updateOne({ _id: userId }, { $set: { skillStates: full } });
    const result = await setup({ status: 200, data: site() }).run();
    expect(result).toMatchObject({ ok: false, code: 'skill_states_full' });
    expect(Object.keys(await states())).toHaveLength(200);
  });
});

describe('refreshSiteSkillCopy', () => {
  const load = async () =>
    (await mongoose.models.Skill.findOne({ source: 'site' }).lean()) as never as {
      _id: Types.ObjectId;
      source: string;
      body: string;
      sourceMetadata: Record<string, unknown>;
    };
  const stored = async () => {
    await setup({ status: 200, data: site() }).run();
    return load();
  };
  const refresh = (
    read: { status: number; data?: unknown },
    skill: Parameters<typeof refreshSiteSkillCopy>[0]['skill'],
  ) => {
    const { client, deps } = setup(read);
    return refreshSiteSkillCopy({ skill, client, userId: userId.toString(), deps });
  };
  const skillState = async (skill: { _id: Types.ObjectId }) => (await states())[String(skill._id)];
  const newer = site({
    updatedAt: '2026-12-02T00:00:00Z',
    files: [{ path: 'SKILL.md', content: '---\nname: offers\n---\nNew body\n', binary: false }],
  });

  // wrong version caught: use-time refresh that never rewrites
  it('rewrites the copy when the site moved on (FR-15)', async () => {
    const skill = await stored();
    expect(await refresh({ status: 200, data: newer }, skill)).toBe('rewritten');
    expect((await load()).body).toContain('New body');
  });

  it('leaves the copy alone when the site timestamp is unchanged', async () => {
    const skill = await stored();
    expect(await refresh({ status: 200, data: site() }, skill)).toBe('current');
    expect((await load()).body).toContain('Body');
  });

  // wrong version caught: a site outage failing the run
  it('falls back to the stored copy when the site errors', async () => {
    const skill = await stored();
    expect(await refresh({ status: 503 }, skill)).toBe('current');
    expect((await load()).body).toContain('Body');
  });

  // wrong version caught: serving a copy of a skill the site no longer lets the person read
  it.each([404, 403])(
    'turns the copy off and reports it gone when the site answers %i',
    async (status) => {
      const skill = await stored();
      expect(await skillState(skill)).toBe(true);
      expect(await refresh({ status }, skill)).toBe('gone');
      expect(await skillState(skill)).toBe(false);
    },
  );

  it('keeps the copy on and in use when the site answers 503', async () => {
    const skill = await stored();
    expect(await refresh({ status: 503 }, skill)).toBe('current');
    expect(await skillState(skill)).toBe(true);
  });

  it('never refreshes a feed-mirrored skill', async () => {
    const skill = { ...(await stored()), source: 'github' };
    expect(await refresh({ status: 200, data: newer }, skill)).toBe('current');
    expect((await load()).body).toContain('Body');
  });

  // wrong version caught: rewriting a same-site-id copy that belongs to a different skill row
  it('leaves a skill that is not the own copy alone', async () => {
    const skill = { ...(await stored()), _id: new Types.ObjectId() };
    expect(await refresh({ status: 200, data: newer }, skill)).toBe('current');
    expect((await load()).body).toContain('Body');
  });

  // wrong version caught: a name now taken by a chat skill failing the run
  it('keeps the stored copy when the site name is now taken by a chat skill', async () => {
    const skill = await stored();
    await mongoose.models.Skill.create({
      name: 'renamed',
      description: 'mine',
      body: 'x',
      author: userId,
      authorName: 'Una',
    });
    expect(await refresh({ status: 200, data: { ...newer, name: 'renamed' } }, skill)).toBe(
      'current',
    );
    expect((await load()).body).toContain('Body');
  });
});
