import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { AllMethods } from '@librechat/data-schemas';
import type { SiteSkillCopyDeps } from './copy';
import { createSkillsSiteClient } from './client';
import { activateSiteSkill } from './copy';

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

let mongoServer: MongoMemoryServer;
let methods: AllMethods;
const userId = new Types.ObjectId();

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  await mongoose.models.Skill.init();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});
beforeEach(async () => {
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
  const authCacheBusts = jest.fn();
  const deps: SiteSkillCopyDeps = {
    findSiteSkillCopy: methods.findSiteSkillCopy,
    upsertSiteSkillCopy: methods.upsertSiteSkillCopy,
    findFeedSkillBySiteId: methods.findFeedSkillBySiteId,
    getUserById: methods.getUserById,
    // data-schemas' updateUser is what busts the auth user cache; the spy marks the call.
    updateUser: async (id, data) => {
      authCacheBusts(id);
      return methods.updateUser(id, data);
    },
  };
  const run = async (args: unknown = { id: 'u1~offers', name: 'offers' }) =>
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
  return { run, request, authCacheBusts };
}

const states = async () => {
  const user = (await mongoose.models.User.findById(userId).lean()) as {
    skillStates?: Record<string, boolean>;
  };
  return { ...user.skillStates };
};
const copies = () => mongoose.models.Skill.find({ source: 'site' }).lean();

describe('activateSiteSkill', () => {
  // wrong version caught: storing the copy but never flipping skillStates, or flipping it without updateUser (stale auth cache)
  it('stores one copy and turns it on for the person (FR-12)', async () => {
    const { run, authCacheBusts } = setup({ status: 200, data: site() });
    const result = await run();
    const [copy] = await copies();
    expect(result).toMatchObject({ ok: true, skill: { id: 'u1~offers', name: 'offers' } });
    expect(await states()).toEqual({ [String(copy._id)]: true });
    expect(authCacheBusts).toHaveBeenCalledWith(userId.toString());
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
    expect(await run({ id: 'u1~offers' })).toMatchObject({ ok: false, code: 'bad_request' });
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
});
