import {
  SITE_SKILL_TOOLS as T,
  SITE_SKILL_APPROVAL_TOOLS,
  SITE_SKILL_CODE_TOOLS,
  siteSkillArgs,
  siteSkillUrl,
} from '../src/skillsSite';

const ok = (tool: keyof typeof siteSkillArgs, v: unknown) =>
  siteSkillArgs[tool].safeParse(v).success;
const share = (groups: string[]) => ({
  id: 'i',
  name: 'n',
  sharing: { level: 'groups', groups },
});

describe('siteSkillArgs boundaries', () => {
  it('search q: empty fails, 1 and 200 pass, 201 fails', () => {
    expect(ok(T.search, { q: '' })).toBe(false);
    expect(ok(T.search, { q: 'a' })).toBe(true);
    expect(ok(T.search, { q: 'a'.repeat(200) })).toBe(true);
    expect(ok(T.search, { q: 'a'.repeat(201) })).toBe(false);
  });

  it('share groups: [] fails, 1 and 50 pass, 51 fails', () => {
    const g = (n: number) => Array.from({ length: n }, (_, i) => `g${i}`);
    expect(ok(T.share, share([]))).toBe(false);
    expect(ok(T.share, share(g(1)))).toBe(true);
    expect(ok(T.share, share(g(50)))).toBe(true);
    expect(ok(T.share, share(g(51)))).toBe(false);
  });

  it.each([T.read, T.versions])('%s requires id and name', (tool) => {
    expect(ok(tool, { id: 'i', name: 'n' })).toBe(true);
    expect(ok(tool, { id: 'i' })).toBe(false);
    expect(ok(tool, { name: 'n' })).toBe(false);
  });

  it('activate requires id, name and a boolean on', () => {
    expect(ok(T.activate, { id: 'i', name: 'n', on: false })).toBe(true);
    expect(ok(T.activate, { id: 'i', name: 'n' })).toBe(false);
    expect(ok(T.activate, { id: 'i', name: 'n', on: 'yes' })).toBe(false);
  });

  it('update requires folder', () => {
    expect(ok(T.update, { id: 'i', name: 'n', folder: 'f' })).toBe(true);
    expect(ok(T.update, { id: 'i', name: 'n' })).toBe(false);
  });

  it('restore requires versionId', () => {
    expect(ok(T.restore, { id: 'i', name: 'n', versionId: 'v' })).toBe(true);
    expect(ok(T.restore, { id: 'i', name: 'n' })).toBe(false);
  });
});

describe('tool sets and url', () => {
  it('approval tools are exactly update, share, restore', () => {
    expect([...SITE_SKILL_APPROVAL_TOOLS]).toEqual([T.update, T.share, T.restore]);
  });

  it('code tools are exactly save, update', () => {
    expect([...SITE_SKILL_CODE_TOOLS]).toEqual([T.save, T.update]);
  });

  it('siteSkillUrl encodes the id and tolerates a trailing slash', () => {
    expect(siteSkillUrl('https://s', 'a/b c')).toBe('https://s/#/skill/a%2Fb%20c');
    expect(siteSkillUrl('https://s/', 'x')).toBe('https://s/#/skill/x');
  });
});
