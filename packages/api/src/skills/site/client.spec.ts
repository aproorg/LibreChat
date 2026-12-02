import type { SiteSkillFile } from './contracts';
import { createSkillsSiteClient } from './client';

const API = 'https://skills.example.test/api';
const TOKEN = 'id-token-secret-1';
const FRESH = 'id-token-secret-2';

const skill = (over: Record<string, unknown> = {}) => ({
  id: 'u1~offers',
  name: 'offers',
  description: 'Use for offers',
  ownerId: 'u1',
  ownerDisplayName: 'Una',
  sharing: { level: 'private' },
  updatedAt: '2026-12-01T00:00:00Z',
  files: [],
  ...over,
});

const file = (path: string, content: string): SiteSkillFile => ({ path, content, binary: false });
const ok = (data: unknown, status = 200) => ({ status, data });

function setup(responses: Array<{ status: number; data?: unknown } | Error>) {
  const request = jest.fn(async () => {
    const next = responses.shift();
    if (next === undefined) throw new Error('unexpected extra request');
    if (next instanceof Error) throw next;
    return next;
  });
  const getIdToken = jest.fn(async ({ forceRefresh }: { forceRefresh: boolean }) =>
    forceRefresh ? FRESH : TOKEN,
  );
  const client = createSkillsSiteClient({ apiUrl: API, getIdToken, http: { request } as never });
  return { client, request, getIdToken };
}

type Sent = {
  url: string;
  method: string;
  timeout: number;
  maxRedirects: number;
  headers: { Authorization: string };
};
const sent = (request: jest.Mock, i = 0) => request.mock.calls[i][0] as Sent;

describe('createSkillsSiteClient', () => {
  describe('identity and destination', () => {
    it('sends every call as the person, to SKILLS_API_URL only', async () => {
      const { client, request } = setup(Array.from({ length: 9 }, () => ok([])));
      const calls = [
        client.search('offers'),
        client.list('mine'),
        client.read('u1~offers'),
        client.importSkill([file('SKILL.md', 'x')]),
        client.update('u1~offers', []),
        client.share('u1~offers', { level: 'private' }),
        client.groups(),
        client.versions('u1~offers'),
        client.restore('u1~offers', 'v1'),
      ];
      await Promise.all(calls);
      expect(request).toHaveBeenCalledTimes(9);
      for (let i = 0; i < 9; i++) {
        // catches: a call that skips the token, or a URL built outside apiUrl
        expect(sent(request, i).headers.Authorization).toBe(`Bearer ${TOKEN}`);
        expect(sent(request, i).url.startsWith(`${API}/`)).toBe(true);
      }
    });

    it('does not double the slash when apiUrl ends with one', async () => {
      const request = jest.fn(async () => ok([]));
      const client = createSkillsSiteClient({
        apiUrl: `${API}/`,
        getIdToken: async () => TOKEN,
        http: { request } as never,
      });
      await client.groups();
      expect(sent(request).url).toBe(`${API}/groups`);
    });

    it('encodes ids and queries so they cannot leave their path segment', async () => {
      const { client, request } = setup([ok(skill()), ok([])]);
      await client.read('a/../b?x=1');
      await client.search('a&b c');
      expect(sent(request, 0).url).toBe(`${API}/skills/a%2F..%2Fb%3Fx%3D1`);
      expect(sent(request, 1).url).toBe(`${API}/search/skills?q=a%26b%20c`);
    });

    it('answers login_expired without any request when there is no token', async () => {
      const request = jest.fn();
      const client = createSkillsSiteClient({
        apiUrl: API,
        getIdToken: async () => null,
        http: { request } as never,
      });
      expect(await client.groups()).toEqual({ ok: false, error: { code: 'login_expired' } });
      expect(request).not.toHaveBeenCalled();
    });

    it('answers login_expired when the token provider throws', async () => {
      const request = jest.fn();
      const client = createSkillsSiteClient({
        apiUrl: API,
        getIdToken: async () => {
          throw new Error(`boom ${TOKEN}`);
        },
        http: { request } as never,
      });
      const result = await client.groups();
      expect(result).toEqual({ ok: false, error: { code: 'login_expired' } });
      expect(request).not.toHaveBeenCalled();
    });

    it('never puts the token in a result or a log line', async () => {
      const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) =>
        jest.spyOn(console, m).mockImplementation(() => undefined),
      );
      const failures = [
        { status: 401 },
        { status: 403, data: { message: 'no' } },
        { status: 422, data: { message: 'bad file' } },
        { status: 500, data: { message: `leak ${TOKEN}` } },
        new Error(`network ${TOKEN}`),
      ];
      const { client } = setup([...failures, ok({ nonsense: true })]);
      const results = [];
      for (let i = 0; i < 5; i++) results.push(await client.groups());
      results.push(await client.groups());
      // catches: echoing an error object, header or upstream message into the result
      expect(JSON.stringify(results)).not.toContain('id-token-secret');
      for (const spy of spies) {
        expect(JSON.stringify(spy.mock.calls)).not.toContain('id-token-secret');
        spy.mockRestore();
      }
    });
  });

  describe('refresh', () => {
    it('retries once on 401 with a forced refresh and the fresh token', async () => {
      const { client, request, getIdToken } = setup([{ status: 401 }, ok([])]);
      expect(await client.groups()).toEqual({ ok: true, value: [] });
      expect(getIdToken.mock.calls.map(([o]) => o.forceRefresh)).toEqual([false, true]);
      expect(sent(request, 1).headers.Authorization).toBe(`Bearer ${FRESH}`);
    });

    it('gives login_expired after a second 401, with exactly two requests', async () => {
      const { client, request, getIdToken } = setup([{ status: 401 }, { status: 401 }]);
      expect(await client.groups()).toEqual({ ok: false, error: { code: 'login_expired' } });
      // catches: no refresh at all, and a refresh loop
      expect(request).toHaveBeenCalledTimes(2);
      expect(getIdToken).toHaveBeenCalledTimes(2);
    });

    it('does not refresh on 403', async () => {
      const { client, getIdToken } = setup([{ status: 403 }]);
      await client.groups();
      expect(getIdToken).toHaveBeenCalledTimes(1);
    });

    it('gives login_expired when the refresh itself yields no token', async () => {
      const request = jest.fn(async () => ({ status: 401 }));
      const getIdToken = jest.fn(async ({ forceRefresh }: { forceRefresh: boolean }) =>
        forceRefresh ? null : TOKEN,
      );
      const client = createSkillsSiteClient({
        apiUrl: API,
        getIdToken,
        http: { request } as never,
      });
      expect(await client.groups()).toEqual({ ok: false, error: { code: 'login_expired' } });
      expect(request).toHaveBeenCalledTimes(1);
    });
  });

  describe('timeout and error map', () => {
    it('asks for a 15000 ms timeout on every request', async () => {
      const { client, request } = setup([ok([])]);
      await client.groups();
      expect(sent(request).timeout).toBe(15000);
    });

    it('follows no redirects, so the token cannot be carried to another host', async () => {
      const { client, request } = setup([ok([])]);
      await client.groups();
      expect(sent(request).maxRedirects).toBe(0);
    });

    it('maps a 302 reply to store_unavailable', async () => {
      const { client } = setup([{ status: 302, data: { message: 'moved' } }]);
      expect(await client.groups()).toEqual({ ok: false, error: { code: 'store_unavailable' } });
    });

    it('does not forward the token if a refusal message echoes it', async () => {
      const { client } = setup([{ status: 422, data: { message: `bad ${TOKEN} header` } }]);
      const result = await client.importSkill([]);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    it.each([
      [403, 'not_allowed'],
      [404, 'not_found'],
      [409, 'name_taken_other'],
      [413, 'too_large'],
      [400, 'refused'],
      [422, 'refused'],
      [500, 'store_unavailable'],
      [503, 'store_unavailable'],
    ])('maps status %i to %s', async (status, code) => {
      const { client } = setup([{ status }]);
      const result = await client.groups();
      expect(result.ok).toBe(false);
      expect(!result.ok && result.error.code).toBe(code);
    });

    it('maps a thrown request (timeout, network) to store_unavailable', async () => {
      const { client } = setup([
        Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' }),
      ]);
      expect(await client.groups()).toEqual({ ok: false, error: { code: 'store_unavailable' } });
    });

    it('maps a reply that does not match its schema to store_unavailable', async () => {
      const { client } = setup([ok({ not: 'a list' })]);
      expect(await client.groups()).toEqual({ ok: false, error: { code: 'store_unavailable' } });
    });

    it('passes a refusal message on, cut at exactly 500 characters', async () => {
      const { client } = setup([
        { status: 422, data: { message: 'a'.repeat(500) } },
        { status: 422, data: { message: 'b'.repeat(501) } },
      ]);
      const exact = await client.importSkill([]);
      const past = await client.importSkill([]);
      expect(!exact.ok && exact.error.message).toBe('a'.repeat(500));
      // catches: > for >= on the cap, and no cap
      expect(!past.ok && past.error.message).toBe('b'.repeat(500));
    });

    it('keeps the site message for refusals only', async () => {
      const { client } = setup([{ status: 403, data: { message: 'owner is Una' } }]);
      expect(await client.groups()).toEqual({ ok: false, error: { code: 'not_allowed' } });
    });

    it('leaves a refusal without a usable message without one', async () => {
      const { client } = setup([{ status: 422, data: 'plain text' }]);
      expect(await client.importSkill([])).toEqual({ ok: false, error: { code: 'refused' } });
    });
  });

  describe('name taken', () => {
    const files = [file('SKILL.md', '---\nname: offers\ndescription: d\n---\nbody')];

    it('is name_taken_own when the person already holds that name', async () => {
      const { client, request } = setup([{ status: 409 }, ok([skill()])]);
      expect(await client.importSkill(files)).toEqual({
        ok: false,
        error: { code: 'name_taken_own' },
      });
      expect(sent(request, 1).url).toBe(`${API}/skills?scope=mine`);
    });

    it.each([
      ['name: offers # note', 'offers'],
      ["name: 'it''s'", "it's"],
      ['name: "it\'s"', "it's"],
    ])('reads the name the way the skill parser does: %s', async (line, name) => {
      const { client } = setup([{ status: 409 }, ok([skill({ name })])]);
      const result = await client.importSkill([
        file('SKILL.md', `---\n${line}\ndescription: d\n---\nbody`),
      ]);
      expect(result).toEqual({ ok: false, error: { code: 'name_taken_own' } });
    });

    it('is name_taken_other when the person holds a different name', async () => {
      const { client } = setup([{ status: 409 }, ok([skill({ name: 'offers-2' })])]);
      // catches: prefix/substring matching of names
      expect(await client.importSkill(files)).toEqual({
        ok: false,
        error: { code: 'name_taken_other' },
      });
    });

    it('is name_taken_other when the own-skill lookup fails', async () => {
      const { client } = setup([{ status: 409 }, { status: 503 }]);
      expect(await client.importSkill(files)).toEqual({
        ok: false,
        error: { code: 'name_taken_other' },
      });
    });

    it('is name_taken_other with no lookup when SKILL.md carries no name', async () => {
      const { client, request } = setup([{ status: 409 }]);
      expect(await client.importSkill([file('SKILL.md', 'no frontmatter')])).toEqual({
        ok: false,
        error: { code: 'name_taken_other' },
      });
      expect(request).toHaveBeenCalledTimes(1);
    });
  });

  describe('read', () => {
    const parts = (files: SiteSkillFile[], size: number) => {
      const bytes = Buffer.from(JSON.stringify(files));
      const out: string[] = [];
      for (let at = 0; at < bytes.length; at += size) {
        out.push(bytes.subarray(at, at + size).toString('base64'));
      }
      return out;
    };

    it('returns an unpaged skill from one request', async () => {
      const { client, request } = setup([ok(skill({ files: [file('SKILL.md', 'x')] }))]);
      const result = await client.read('u1~offers');
      expect(result.ok && result.value.files).toEqual([file('SKILL.md', 'x')]);
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('joins a paged skill from parts 0..n-1 in order, at the skill version', async () => {
      const files = [file('SKILL.md', 'héllo wörld 🌍'), file('a.txt', 'z'.repeat(40))];
      const pieces = parts(files, 7); // splits inside the multi-byte characters
      const { client, request } = setup([
        ok(skill({ filesParts: pieces.length, filesVersion: 'v 1' })),
        ...pieces.map((data) => ok({ data })),
      ]);
      const result = await client.read('u1~offers');
      expect(result.ok && result.value.files).toEqual(files);
      expect(request).toHaveBeenCalledTimes(pieces.length + 1);
      for (let k = 0; k < pieces.length; k++) {
        // catches: parts requested out of order, 1-based, or without the version
        expect(sent(request, k + 1).url).toBe(
          `${API}/skills/u1~offers/files/parts/${k}?version=v%201`,
        );
      }
    });

    it('fails the whole read when one part fails', async () => {
      const pieces = parts([file('SKILL.md', 'x')], 5);
      const { client } = setup([
        ok(skill({ filesParts: pieces.length, filesVersion: 'v1' })),
        ok({ data: pieces[0] }),
        { status: 404 },
      ]);
      expect(await client.read('u1~offers')).toEqual({ ok: false, error: { code: 'not_found' } });
    });

    it('answers store_unavailable when the joined parts are not a file list', async () => {
      const { client } = setup([
        ok(skill({ filesParts: 1, filesVersion: 'v1' })),
        ok({ data: Buffer.from('not json').toString('base64') }),
      ]);
      expect(await client.read('u1~offers')).toEqual({
        ok: false,
        error: { code: 'store_unavailable' },
      });
    });

    it('answers store_unavailable when a part is not valid UTF-8', async () => {
      const { client } = setup([
        ok(skill({ filesParts: 1, filesVersion: 'v1' })),
        ok({ data: Buffer.from([0xff, 0xfe]).toString('base64') }),
      ]);
      expect(await client.read('u1~offers')).toEqual({
        ok: false,
        error: { code: 'store_unavailable' },
      });
    });
  });

  describe('verbs', () => {
    it('sends import, update, share and restore bodies as the site expects', async () => {
      const files = [file('SKILL.md', 'x')];
      const { client, request } = setup([ok(skill()), ok(skill()), ok(skill()), ok(skill())]);
      await client.importSkill(files);
      await client.update('u1~offers', files);
      await client.share('u1~offers', { level: 'groups', groups: ['g1'] });
      await client.restore('u1~offers', 'v9');
      const call = (i: number) =>
        (request.mock.calls as unknown as Array<[Sent & { data: unknown }]>)[i][0];
      expect([call(0).method, call(0).data]).toEqual(['POST', { files }]);
      expect([call(1).method, call(1).data]).toEqual(['PUT', { files, cause: 'save' }]);
      expect([call(2).method, call(2).data]).toEqual(['PUT', { level: 'groups', groups: ['g1'] }]);
      expect([call(3).method, call(3).data]).toEqual(['POST', { versionId: 'v9' }]);
    });

    it('returns search results in the order the site gave them', async () => {
      const list = [skill({ id: 'u1~b', name: 'b' }), skill({ id: 'u2~a', name: 'a' })];
      const { client } = setup([ok(list)]);
      const result = await client.search('x');
      expect(result.ok && result.value.map((s) => s.name)).toEqual(['b', 'a']);
    });

    it('maps a search 404 to not_found so the caller can fall back', async () => {
      const { client } = setup([{ status: 404 }]);
      expect(await client.search('x')).toEqual({ ok: false, error: { code: 'not_found' } });
    });
  });
});
