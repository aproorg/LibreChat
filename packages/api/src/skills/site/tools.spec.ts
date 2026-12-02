import { Types } from 'mongoose';
import { SITE_SKILL_TOOLS, SITE_SKILL_SEARCH_MAX_QUERY } from 'librechat-data-provider';
import type { Agent } from 'librechat-data-provider';
import {
  HINTS,
  readSkillsSiteConfig,
  getSiteSkillActivateToolDefinition,
  handleSiteSkillSave,
  handleSiteSkillUpdate,
  handleSiteSkillToolCall,
  getSiteSkillToolDefinitions,
} from './tools';
import { handleSiteSkillShare, handleSiteSkillVersions, handleSiteSkillRestore } from './manage';
import { isCodeSessionToolName } from '~/agents/tools';
import { injectSkillCatalog } from '~/agents/skills';
import { createSkillsSiteClient } from './client';
import { SITE_FOLDER_MAX_FILES } from './folder';

const SITE = 'https://skills.example.test/';
const TOKEN = 'id-token-secret-1';

const skill = (over: Record<string, unknown> = {}) => ({
  id: 'u1~offers',
  name: 'offers',
  description: 'Use for offers',
  ownerId: 'u1',
  ownerDisplayName: 'Una',
  sharing: { level: 'private' },
  updatedAt: '2026-12-01T00:00:00Z',
  ...over,
});
const ok = (data: unknown, status = 200) => ({ status, data });

function setup(responses: Array<{ status: number; data?: unknown }>) {
  const request = jest.fn(async () => {
    const next = responses.shift();
    if (next === undefined) throw new Error('unexpected extra request');
    return next;
  });
  const client = createSkillsSiteClient({
    apiUrl: 'https://api.example.test',
    getIdToken: async () => TOKEN,
    http: { request } as never,
  });
  const run = async (name: 'skills_site_search' | 'skills_site_read', args: unknown) =>
    JSON.parse(await handleSiteSkillToolCall({ name, args, client, siteUrl: SITE }));
  return { run, request };
}

const urlOf = (request: jest.Mock, i: number) => (request.mock.calls[i][0] as { url: string }).url;

describe('readSkillsSiteConfig', () => {
  it('returns both addresses when both are set', () => {
    expect(
      readSkillsSiteConfig({ SKILLS_API_URL: 'https://a', SKILLS_SITE_URL: 'https://s' }),
    ).toEqual({ apiUrl: 'https://a', siteUrl: 'https://s' });
  });

  it.each([
    [{ SKILLS_SITE_URL: 'https://s' }],
    [{ SKILLS_API_URL: 'https://a' }],
    [{ SKILLS_API_URL: '', SKILLS_SITE_URL: 'https://s' }],
    [{}],
  ])('returns null when an address is unset or empty (%j)', (env) => {
    expect(readSkillsSiteConfig(env)).toBeNull();
  });
});

describe('getSiteSkillToolDefinitions', () => {
  it('offers search and read with the argument limits the handler enforces', () => {
    const defs = getSiteSkillToolDefinitions();
    expect(defs.map((d) => d.name)).toEqual([SITE_SKILL_TOOLS.search, SITE_SKILL_TOOLS.read]);
    const [search, read] = defs;
    expect(search.parameters).toMatchObject({
      required: ['q'],
      properties: { q: { type: 'string', minLength: 1, maxLength: SITE_SKILL_SEARCH_MAX_QUERY } },
    });
    expect(read.parameters).toMatchObject({ required: ['id', 'name'] });
  });
});

describe('activate and error hints', () => {
  it('requires id, name and on in the activate definition', () => {
    expect(getSiteSkillActivateToolDefinition().parameters?.required).toEqual(['id', 'name', 'on']);
  });

  it.each(['name_taken_chat', 'skill_states_full'] as const)('has a hint for %s', (code) => {
    expect(HINTS[code]).toEqual(expect.any(String));
    expect(HINTS[code].length).toBeGreaterThan(0);
  });
});

describe('search', () => {
  it('returns the API list in its order with a site link per skill', async () => {
    const { run, request } = setup([
      ok([skill({ id: 'b/1 x', name: 'beta' }), skill({ id: 'a1', name: 'alpha' })]),
    ]);
    const out = await run('skills_site_search', { q: 'offers & more' });
    expect(urlOf(request, 0)).toBe('https://api.example.test/search/skills?q=offers%20%26%20more');
    expect(out.ok).toBe(true);
    expect(out.skills.map((s: { name: string }) => s.name)).toEqual(['beta', 'alpha']);
    // catches: a link built without encoding the id or without trimming the site's trailing slash
    expect(out.skills[0].url).toBe('https://skills.example.test/#/skill/b%2F1%20x');
    expect(out.skills[0]).toMatchObject({ ownerDisplayName: 'Una', sharing: { level: 'private' } });
  });

  it.each([
    [24, 24],
    [25, 25],
    [26, 25],
  ])('shows %i matches as %i (catches a cap of > 25 or no cap)', async (given, shown) => {
    const list = Array.from({ length: given }, (_, i) => skill({ id: `s${i}`, name: `s${i}` }));
    const out = await setup([ok(list)]).run('skills_site_search', { q: 'x' });
    expect(out.skills.map((s: { name: string }) => s.name)).toEqual(
      list.slice(0, shown).map((s) => s.name),
    );
  });

  it('returns an empty list when nothing matches', async () => {
    expect(await setup([ok([])]).run('skills_site_search', { q: 'x' })).toEqual({
      ok: true,
      skills: [],
    });
  });

  it.each([
    ['empty query', ''],
    ['a query one past the limit', 'x'.repeat(SITE_SKILL_SEARCH_MAX_QUERY + 1)],
    ['a non-string query', 7],
  ])('refuses %s without calling the site', async (_label, q) => {
    const { run, request } = setup([]);
    const out = await run('skills_site_search', { q });
    expect(out).toMatchObject({ ok: false, code: 'bad_request' });
    expect(request).not.toHaveBeenCalled();
  });

  it('accepts a query exactly at the limit', async () => {
    const out = await setup([ok([])]).run('skills_site_search', {
      q: 'x'.repeat(SITE_SKILL_SEARCH_MAX_QUERY),
    });
    expect(out.ok).toBe(true);
  });

  describe('when the site has no search yet (404)', () => {
    const mine = [
      skill({ id: 'm1', name: 'offer-writer', description: 'Writes things' }),
      skill({ id: 'm2', name: 'other', description: 'Handy' }),
    ];
    const shared = [
      skill({ id: 's1', name: 'pricing', description: 'Use when drafting OFFERS for a client' }),
      skill({ id: 'm1', name: 'offer-writer', description: 'Writes things' }),
    ];

    it('lists mine and shared, filters on name and description, own first, once each', async () => {
      const { run, request } = setup([{ status: 404 }, ok(mine), ok(shared)]);
      const out = await run('skills_site_search', { q: 'offer' });
      expect(urlOf(request, 1)).toBe('https://api.example.test/skills?scope=mine');
      expect(urlOf(request, 2)).toBe('https://api.example.test/skills?scope=shared');
      // catches: shared before mine, a name-only filter, a case-sensitive filter, no de-duplication
      expect(out.skills.map((s: { id: string }) => s.id)).toEqual(['m1', 's1']);
    });

    it('caps the filtered list at 25', async () => {
      const many = Array.from({ length: 30 }, (_, i) => skill({ id: `m${i}`, name: `offer${i}` }));
      const out = await setup([{ status: 404 }, ok(many), ok([])]).run('skills_site_search', {
        q: 'offer',
      });
      expect(out.skills).toHaveLength(25);
    });

    it('reports a failed listing instead of an empty result', async () => {
      const out = await setup([{ status: 404 }, ok(mine), { status: 500 }]).run(
        'skills_site_search',
        { q: 'offer' },
      );
      // catches: swallowing the failure and showing "no skills found"
      expect(out).toMatchObject({ ok: false, code: 'store_unavailable' });
    });
  });

  it('does not fall back on a failure other than 404', async () => {
    const { run, request } = setup([{ status: 403 }]);
    const out = await run('skills_site_search', { q: 'offer' });
    expect(out).toMatchObject({ ok: false, code: 'not_allowed' });
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('read', () => {
  const full = (over: Record<string, unknown> = {}) => ({
    ...skill(),
    files: [
      { path: 'SKILL.md', content: '# offers', binary: false },
      { path: 'logo.png', content: 'QUJD', binary: true },
    ],
    ...over,
  });
  const ARGS = { id: 'u1~offers', name: 'offers' };

  it('returns the skill with its files and a site link', async () => {
    const out = await setup([ok(full())]).run('skills_site_read', ARGS);
    expect(out.ok).toBe(true);
    expect(out.skill.url).toBe('https://skills.example.test/#/skill/u1~offers');
    expect(out.skill.sharing).toEqual({ level: 'private' });
    expect(out.skill.files[0]).toEqual({ path: 'SKILL.md', content: '# offers', binary: false });
  });

  it('names a binary file without sending its bytes to the model', async () => {
    const out = await setup([ok(full())]).run('skills_site_read', ARGS);
    expect(out.skill.files[1]).toEqual({ path: 'logo.png', binary: true });
  });

  it('joins a paged skill in order', async () => {
    const files = [
      { path: 'SKILL.md', content: 'AB', binary: false },
      { path: 'b.md', content: 'CD', binary: false },
    ];
    const bytes = Buffer.from(JSON.stringify(files));
    const half = Math.ceil(bytes.length / 2);
    const out = await setup([
      ok(full({ files: [], filesParts: 2, filesVersion: 'v9' })),
      ok({ data: bytes.subarray(0, half).toString('base64') }),
      ok({ data: bytes.subarray(half).toString('base64') }),
    ]).run('skills_site_read', ARGS);
    expect(out.skill.files.map((f: { path: string }) => f.path)).toEqual(['SKILL.md', 'b.md']);
  });

  it('refuses when the site names the id differently, and shows no files', async () => {
    const out = await setup([ok(full({ name: 'renamed' }))]).run('skills_site_read', ARGS);
    // catches: reading without comparing the model's name to the site's name
    expect(out).toMatchObject({ ok: false, code: 'name_mismatch' });
    expect(JSON.stringify(out)).not.toContain('# offers');
  });

  it.each([[{ id: '', name: 'offers' }], [{ id: 'u1~offers', name: '' }], [{ id: 'u1~offers' }]])(
    'refuses incomplete arguments %j',
    async (args) => {
      const { run, request } = setup([]);
      expect(await run('skills_site_read', args)).toMatchObject({ ok: false, code: 'bad_request' });
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each([
    [404, 'not_found'],
    [403, 'not_allowed'],
    [500, 'store_unavailable'],
  ])('maps a %i answer to %s with a hint for the model', async (status, code) => {
    const out = await setup([{ status }]).run('skills_site_read', { id: 'x', name: 'x' });
    expect(out).toMatchObject({ ok: false, code });
    expect(typeof out.hint).toBe('string');
    expect(out.hint.length).toBeGreaterThan(0);
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });

  it('answers login_expired when the sign-in cannot be refreshed', async () => {
    const out = await setup([{ status: 401 }, { status: 401 }]).run('skills_site_read', {
      id: 'x',
      name: 'x',
    });
    expect(out).toMatchObject({ ok: false, code: 'login_expired' });
  });
});

describe('injectSkillCatalog with site skills', () => {
  const run = async (siteSkillsAvailable?: boolean) => {
    const toolRegistry = new Map();
    const result = await injectSkillCatalog({
      agent: { id: 'a', instructions: '' } as unknown as Agent,
      toolDefinitions: undefined,
      toolRegistry: toolRegistry as never,
      accessibleSkillIds: [new Types.ObjectId()],
      contextWindowTokens: 200_000,
      listSkillsByAccess: jest.fn(async () => ({ skills: [], has_more: false, after: null })),
      siteSkillsAvailable,
    });
    return { result, toolRegistry };
  };
  const names = (defs?: Array<{ name: string }>) => (defs ?? []).map((d) => d.name);

  it('registers search and read in the model definitions, the registry and the tool names', async () => {
    const { result, toolRegistry } = await run(true);
    const both = ['skills_site_search', 'skills_site_read'];
    expect(names(result.toolDefinitions)).toEqual(expect.arrayContaining(both));
    expect(both.every((n) => toolRegistry.has(n))).toBe(true);
    expect(result.toolNames).toEqual(expect.arrayContaining(both));
  });

  it.each([[false], [undefined]])('registers neither when availability is %s', async (flag) => {
    const { result, toolRegistry } = await run(flag);
    expect(names(result.toolDefinitions).some((n) => n.startsWith('skills_site_'))).toBe(false);
    expect(toolRegistry.has('skills_site_read')).toBe(false);
  });
});

describe('handleSiteSkillSave', () => {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const SKILL_MD = '---\nname: fundargerð\ndescription: Þetta er æfing á íslensku\n---\nÞ ð æ\n';

  /** A sandbox holding `files` (path -> text); answers the listing and the read commands. */
  const sandbox = (files: Record<string, string>) =>
    jest.fn(async (code: string) => {
      const entries = Object.entries(files);
      const stdout = code.includes('PATHS =')
        ? JSON.stringify({ files: entries.map(([p, t]) => [p, b64(t)]) })
        : JSON.stringify({ files: entries.map(([p, t]) => [p, Buffer.byteLength(t)]) });
      return { stdout, stderr: '' };
    });

  const save = async (
    args: unknown,
    responses: Array<{ status: number; data?: unknown }>,
    exec: (code: string) => Promise<{ stdout: string; stderr: string } | null>,
  ) => {
    const { request } = setup(responses);
    const client = createSkillsSiteClient({
      apiUrl: 'https://api.example.test',
      getIdToken: async () => TOKEN,
      http: { request } as never,
    });
    const out = JSON.parse(await handleSiteSkillSave({ args, client, siteUrl: SITE, exec }));
    return { out, request };
  };

  it('imports the folder as one POST and answers with the new skill and its link', async () => {
    const created = skill({ id: 'u1~fundargerð', name: 'fundargerð', files: [] });
    const exec = sandbox({ 'SKILL.md': SKILL_MD });
    const { out, request } = await save(
      { folder: '/mnt/data/fundargerd' },
      [ok(created, 201)],
      exec,
    );
    expect(request).toHaveBeenCalledTimes(1);
    const [[sent]] = request.mock.calls as unknown as [
      [{ method: string; url: string; data: unknown }],
    ];
    expect(sent.method).toBe('POST');
    expect(sent.url).toBe('https://api.example.test/skills/import');
    // catches decoding the base64 as latin1 / ascii instead of UTF-8
    expect(sent.data).toEqual({ files: [{ path: 'SKILL.md', content: SKILL_MD, binary: false }] });
    expect(out).toEqual({
      ok: true,
      skill: {
        id: 'u1~fundargerð',
        name: 'fundargerð',
        description: 'Use for offers',
        ownerDisplayName: 'Una',
        sharing: { level: 'private' },
        url: `https://skills.example.test/#/skill/${encodeURIComponent('u1~fundargerð')}`,
      },
    });
  });

  it("says name_taken_own when the 409 is on the person's own skill", async () => {
    const exec = sandbox({ 'SKILL.md': SKILL_MD });
    const { out } = await save(
      { folder: '/mnt/data/f' },
      [{ status: 409 }, ok([skill({ name: 'fundargerð' })])],
      exec,
    );
    expect(out.ok).toBe(false);
    expect(out.code).toBe('name_taken_own');
    expect(out.hint).toBe('The person already has a skill with this name.');
  });

  it("says name_taken_other when the 409 is not on one of the person's skills", async () => {
    const exec = sandbox({ 'SKILL.md': SKILL_MD });
    const { out } = await save(
      { folder: '/mnt/data/f' },
      [{ status: 409 }, ok([skill({ name: 'annad' })])],
      exec,
    );
    expect(out.code).toBe('name_taken_other');
  });

  it('answers folder_unreadable and makes no site call when the code API is unset', async () => {
    const { out, request } = await save({ folder: '/mnt/data/f' }, [], async () => null);
    expect(out.code).toBe('folder_unreadable');
    expect(request).not.toHaveBeenCalled();
  });

  it.each([['/mnt/data'], ['/etc/passwd'], ['/mnt/datax/f'], ['/mnt/data/../etc']])(
    'refuses %s without running anything in the sandbox',
    async (folder) => {
      const exec = sandbox({ 'SKILL.md': SKILL_MD });
      const { out, request } = await save({ folder }, [], exec);
      expect(out.code).toBe('folder_unreadable');
      expect(exec).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    },
  );

  it.each([[{}], [{ folder: '' }], [{ folder: 5 }], [undefined]])(
    'answers bad_request for arguments %j',
    async (args) => {
      const exec = sandbox({});
      const { out, request } = await save(args, [], exec);
      expect(out.code).toBe('bad_request');
      expect(exec).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    },
  );

  it('answers too_large and sends nothing for one file past the file limit', async () => {
    const files = Object.fromEntries(
      Array.from({ length: SITE_FOLDER_MAX_FILES + 1 }, (_, i) => [`f${i}.md`, 'x']),
    );
    const { out, request } = await save({ folder: '/mnt/data/f' }, [], sandbox(files));
    expect(out.code).toBe('too_large');
    expect(request).not.toHaveBeenCalled();
  });

  it('answers login_expired when there is no ID token', async () => {
    const request = jest.fn();
    const client = createSkillsSiteClient({
      apiUrl: 'https://api.example.test',
      getIdToken: async () => null,
      http: { request } as never,
    });
    const out = JSON.parse(
      await handleSiteSkillSave({
        args: { folder: '/mnt/data/f' },
        client,
        siteUrl: SITE,
        exec: sandbox({ 'SKILL.md': SKILL_MD }),
      }),
    );
    expect(out.code).toBe('login_expired');
    expect(request).not.toHaveBeenCalled();
  });

  it('is a code-session tool, and search and read are not', () => {
    expect(isCodeSessionToolName('skills_site_save')).toBe(true);
    expect(isCodeSessionToolName('skills_site_update')).toBe(true);
    expect(isCodeSessionToolName('skills_site_search')).toBe(false);
    expect(isCodeSessionToolName('skills_site_read')).toBe(false);
  });
});

describe('handleSiteSkillUpdate', () => {
  const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
  const SKILL_MD = '---\nname: offers\ndescription: Use for offers\n---\nNew body\n';
  const sandbox = () =>
    jest.fn(async (code: string) => ({
      stdout: code.includes('PATHS =')
        ? JSON.stringify({ files: [['SKILL.md', b64(SKILL_MD)]] })
        : JSON.stringify({ files: [['SKILL.md', Buffer.byteLength(SKILL_MD)]] }),
      stderr: '',
    }));
  const current = skill({ files: [{ path: 'SKILL.md', content: 'old', binary: false }] });
  const args = { id: 'u1~offers', name: 'offers', folder: '/mnt/data/offers' };

  const update = async (
    input: unknown,
    responses: Array<{ status: number; data?: unknown }>,
    exec: (code: string) => Promise<{ stdout: string; stderr: string } | null> = sandbox(),
  ) => {
    const { request } = setup(responses);
    const client = createSkillsSiteClient({
      apiUrl: 'https://api.example.test',
      getIdToken: async () => TOKEN,
      http: { request } as never,
    });
    const out = JSON.parse(
      await handleSiteSkillUpdate({ args: input, client, siteUrl: SITE, exec }),
    );
    return { out, request };
  };

  it('reads the skill, then PUTs the folder files, and answers with the skill and its link', async () => {
    const { out, request } = await update(args, [ok(current), ok(current)]);
    expect(request).toHaveBeenCalledTimes(2);
    const [, [put]] = request.mock.calls as unknown as [
      unknown,
      [{ method: string; url: string; data: unknown }],
    ];
    expect(put.method).toBe('PUT');
    expect(put.url).toBe(`https://api.example.test/skills/${encodeURIComponent('u1~offers')}`);
    expect(put.data).toEqual({
      files: [{ path: 'SKILL.md', content: SKILL_MD, binary: false }],
      cause: 'save',
    });
    expect(out).toEqual({
      ok: true,
      skill: {
        id: 'u1~offers',
        name: 'offers',
        description: 'Use for offers',
        ownerDisplayName: 'Una',
        sharing: { level: 'private' },
        url: `https://skills.example.test/#/skill/${encodeURIComponent('u1~offers')}`,
      },
    });
  });

  // catches skipping the name check: the id alone would then be trusted
  it("answers name_mismatch and writes nothing when the name is not the id's", async () => {
    const exec = sandbox();
    const { out, request } = await update({ ...args, name: 'other' }, [ok(current)], exec);
    expect(out.code).toBe('name_mismatch');
    expect(request).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([[{}], [{ id: 'u1~offers', name: 'offers' }], [{ ...args, folder: '' }], [undefined]])(
    'answers bad_request for arguments %j without any call',
    async (input) => {
      const exec = sandbox();
      const { out, request } = await update(input, [], exec);
      expect(out.code).toBe('bad_request');
      expect(request).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    },
  );

  it('answers not_found when the skill is gone, without reading the folder', async () => {
    const exec = sandbox();
    const { out, request } = await update(args, [{ status: 404 }], exec);
    expect(out.code).toBe('not_found');
    expect(request).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalled();
  });

  it('answers folder_unreadable and does not PUT when the folder cannot be read', async () => {
    const { out, request } = await update(args, [ok(current)], async () => null);
    expect(out.code).toBe('folder_unreadable');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('passes the site refusal of the PUT on', async () => {
    const { out } = await update(args, [ok(current), { status: 403 }]);
    expect(out).toMatchObject({ ok: false, code: 'not_allowed' });
  });
});

describe('share, versions and restore', () => {
  const current = skill({ files: [{ path: 'SKILL.md', content: 'old', binary: false }] });
  const base = { id: 'u1~offers', name: 'offers' };
  const skillUrl = `https://api.example.test/skills/${encodeURIComponent('u1~offers')}`;
  const groups = [
    { id: 'g1', name: 'Sales' },
    { id: 'g2', name: 'Support' },
  ];
  const versionRows = [
    { id: 'v2', savedAt: '2026-12-01T10:00:00Z', savedByDisplayName: 'Una', cause: 'save' },
    { id: 'v1', savedAt: '2026-11-30T10:00:00Z', savedByDisplayName: 'Una', cause: 'upload' },
  ];
  type Handle = typeof handleSiteSkillShare;
  type Sent = { method: string; url: string; data: unknown };
  const call = async (
    handle: Handle,
    args: unknown,
    responses: Array<{ status: number; data?: unknown }>,
  ) => {
    const { request } = setup(responses);
    const client = createSkillsSiteClient({
      apiUrl: 'https://api.example.test',
      getIdToken: async () => TOKEN,
      http: { request } as never,
    });
    const out = JSON.parse(await handle({ args, client, siteUrl: SITE }));
    const sent = (request.mock.calls as unknown as Array<[Sent]>).map(([c]) => c);
    return { out, sent };
  };
  const sharedBack = skill({
    sharing: { level: 'groups', groups: ['g2', 'g1'] },
    sharedGroups: groups,
    files: [{ path: 'SKILL.md', content: 'old', binary: false }],
  });
  const groupsShare = (names: string[]) => ({
    ...base,
    sharing: { level: 'groups', groups: names },
  });

  it('resolves group names to ids, PUTs the sharing and answers with the groups by name', async () => {
    const { out, sent } = await call(handleSiteSkillShare, groupsShare(['Support', 'Sales']), [
      ok(current),
      ok(groups),
      ok(sharedBack),
    ]);
    expect(sent[2].method).toBe('PUT');
    expect(sent[2].url).toBe(`${skillUrl}/sharing`);
    expect(sent[2].data).toEqual({ level: 'groups', groups: ['g2', 'g1'] });
    expect(out.ok).toBe(true);
    expect(out.skill.sharing).toEqual({ level: 'groups', groups: ['g2', 'g1'] });
    expect(out.skill.sharedGroups).toEqual(groups);
    expect(out.skill.files).toBeUndefined();
  });

  // catches silently dropping the unknown name and sharing with the rest
  it('answers unknown_group naming the unknown names, and sends no PUT', async () => {
    const { out, sent } = await call(
      handleSiteSkillShare,
      groupsShare(['Sales', 'Nope', 'Ghosts']),
      [ok(current), ok(groups)],
    );
    expect(out.code).toBe('unknown_group');
    expect(out.hint).toContain('Nope');
    expect(out.hint).toContain('Ghosts');
    expect(out.hint).toContain('Sales');
    expect(out.hint).toContain('Support');
    expect(sent.map((c) => c.method)).toEqual(['GET', 'GET']);
  });

  // catches a case-insensitive, trimmed or prefix match that would share with the wrong group
  it.each([['sales'], ['Sal'], ['Sales ']])(
    'does not match the group name %j loosely',
    async (n) => {
      const { out, sent } = await call(handleSiteSkillShare, groupsShare([n]), [
        ok(current),
        ok(groups),
      ]);
      expect(out.code).toBe('unknown_group');
      expect(sent).toHaveLength(2);
    },
  );

  // catches picking the first of two groups that carry the same name
  it('answers unknown_group when two groups carry the name', async () => {
    const twins = [...groups, { id: 'g3', name: 'Sales' }];
    const { out, sent } = await call(handleSiteSkillShare, groupsShare(['Sales']), [
      ok(current),
      ok(twins),
    ]);
    expect(out.code).toBe('unknown_group');
    expect(out.hint).toContain('Sales');
    expect(out.hint).toContain('Support');
    expect(sent).toHaveLength(2);
  });

  // catches sending one group id twice when the model repeats a name
  it('sends each group id once when a name is repeated', async () => {
    const { out, sent } = await call(handleSiteSkillShare, groupsShare(['Sales', 'Sales']), [
      ok(current),
      ok(groups),
      ok(sharedBack),
    ]);
    expect(out.ok).toBe(true);
    expect(sent[2].data).toEqual({ level: 'groups', groups: ['g1'] });
  });

  it.each([[{ level: 'private' }], [{ level: 'everyone' }]])(
    'PUTs %j without listing groups',
    async (sharing) => {
      const { out, sent } = await call(handleSiteSkillShare, { ...base, sharing }, [
        ok(current),
        ok({ ...current, sharing }),
      ]);
      expect(out.ok).toBe(true);
      expect(sent.map((c) => c.method)).toEqual(['GET', 'PUT']);
      expect(sent[1].data).toEqual(sharing);
    },
  );

  // catches skipping the name check: the id alone would then be trusted
  it('answers name_mismatch for share, versions and restore without a write', async () => {
    const inputs: Array<[Handle, unknown]> = [
      [handleSiteSkillShare, { ...base, name: 'other', sharing: { level: 'everyone' } }],
      [handleSiteSkillVersions, { ...base, name: 'other' }],
      [handleSiteSkillRestore, { ...base, name: 'other', versionId: 'v1' }],
    ];
    for (const [handle, args] of inputs) {
      const { out, sent } = await call(handle, args, [ok(current)]);
      expect(out.code).toBe('name_mismatch');
      expect(sent).toHaveLength(1);
    }
  });

  it.each([
    ['share with no groups', handleSiteSkillShare, groupsShare([])],
    ['share with a bad level', handleSiteSkillShare, { ...base, sharing: { level: 'world' } }],
    ['versions without a name', handleSiteSkillVersions, { id: 'u1~offers' }],
    ['restore without a version', handleSiteSkillRestore, base],
    ['restore with an empty version', handleSiteSkillRestore, { ...base, versionId: '' }],
  ])('answers bad_request for %s without any call', async (_l, handle, args) => {
    const { out, sent } = await call(handle, args, []);
    expect(out.code).toBe('bad_request');
    expect(sent).toHaveLength(0);
  });

  it('passes a groups failure on and sends no PUT', async () => {
    const { out, sent } = await call(handleSiteSkillShare, groupsShare(['Sales']), [
      ok(current),
      { status: 503 },
    ]);
    expect(out.code).toBe('store_unavailable');
    expect(sent).toHaveLength(2);
  });

  it('passes the refusal of the sharing PUT on', async () => {
    const { out } = await call(handleSiteSkillShare, { ...base, sharing: { level: 'everyone' } }, [
      ok(current),
      { status: 403 },
    ]);
    expect(out).toMatchObject({ ok: false, code: 'not_allowed' });
  });

  it('lists the versions after the name check', async () => {
    const { out, sent } = await call(handleSiteSkillVersions, base, [ok(current), ok(versionRows)]);
    expect(out).toEqual({ ok: true, versions: versionRows });
    expect(sent[1].method).toBe('GET');
    expect(sent[1].url).toBe(`${skillUrl}/versions`);
  });

  it('answers not_found for versions of a skill that is gone', async () => {
    const { out } = await call(handleSiteSkillVersions, base, [{ status: 404 }]);
    expect(out.code).toBe('not_found');
  });

  it('POSTs the restore with the version id and answers with the skill', async () => {
    const { out, sent } = await call(handleSiteSkillRestore, { ...base, versionId: 'v1' }, [
      ok(current),
      ok(current),
    ]);
    expect(sent[1].method).toBe('POST');
    expect(sent[1].url).toBe(`${skillUrl}/restore`);
    expect(sent[1].data).toEqual({ versionId: 'v1' });
    expect(out.ok).toBe(true);
    expect(out.skill).toMatchObject({
      id: 'u1~offers',
      name: 'offers',
      sharing: { level: 'private' },
    });
    expect(out.skill.files).toBeUndefined();
  });

  it('answers not_found when the version is gone', async () => {
    const { out } = await call(handleSiteSkillRestore, { ...base, versionId: 'v9' }, [
      ok(current),
      { status: 404 },
    ]);
    expect(out.code).toBe('not_found');
  });

  it('is not a code-session tool for any of the three', () => {
    for (const n of ['skills_site_share', 'skills_site_versions', 'skills_site_restore']) {
      expect(isCodeSessionToolName(n)).toBe(false);
    }
  });
});
