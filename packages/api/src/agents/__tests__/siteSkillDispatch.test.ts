import type {
  ToolCallRequest,
  ToolExecuteBatchRequest,
  ToolExecuteResult,
} from '@librechat/agents';
import type { ServerRequest } from '~/types';
import { createToolExecuteHandler, ToolExecuteOptions } from '../handlers';
import { createSkillsSiteClient } from '~/skills/site';

const SITE = 'https://skills.example.test';
const API = 'https://api.example.test';

const summary = {
  id: 'u1~offers',
  name: 'offers',
  description: 'Use for offers',
  ownerId: 'u1',
  ownerDisplayName: 'Una',
  sharing: { level: 'private' },
  updatedAt: '2026-12-01T00:00:00Z',
};

const APPROVAL_ON = { endpoints: { agents: { toolApproval: { enabled: true } } } };

function person(id: string, config: object = {}) {
  return { user: { id }, config } as unknown as ServerRequest;
}

/** One id token per person, looked up by the request the handler hands to `getClient`. */
function setup(siteSkills: boolean) {
  const idTokens = new Map<ServerRequest, string>();
  const clientRequests: ServerRequest[] = [];
  const request = jest.fn(async (_config: { headers: { Authorization: string } }) => ({
    status: 200,
    data: [summary],
  }));
  const options: Partial<ToolExecuteOptions> = siteSkills
    ? {
        siteSkills: {
          siteUrl: SITE,
          getClient: (req) => {
            clientRequests.push(req);
            return createSkillsSiteClient({
              apiUrl: API,
              http: { request } as never,
              getIdToken: async () => idTokens.get(req),
            });
          },
        },
      }
    : {};

  const run = (req: ServerRequest | undefined, toolCalls: ToolCallRequest[]) => {
    const loadTools: ToolExecuteOptions['loadTools'] = jest.fn(async () => ({
      loadedTools: [] as never[],
      configurable: req ? { req } : undefined,
    }));
    const handler = createToolExecuteHandler({ loadTools, ...options });
    return new Promise<ToolExecuteResult[]>((resolve, reject) => {
      handler.handle('on_tool_execute', { toolCalls, resolve, reject } as ToolExecuteBatchRequest);
    });
  };
  return { idTokens, clientRequests, request, run };
}

const search = (id: string, q: unknown = 'offers'): ToolCallRequest => ({
  id,
  name: 'skills_site_search',
  args: { q },
});

describe('site skill dispatch through the tool-execute handler', () => {
  it("calls the skills site with the signed-in person's own id token", async () => {
    const { idTokens, clientRequests, request, run } = setup(true);
    const una = person('u1');
    const bo = person('u2');
    idTokens.set(una, 'id-token-una');
    idTokens.set(bo, 'id-token-bo');

    const [first] = await run(una, [search('c1')]);
    const [second] = await run(bo, [search('c2')]);

    expect(first.status).toBe('success');
    expect(JSON.parse(first.content as string)).toMatchObject({ ok: true });
    expect(second.status).toBe('success');
    const sent = request.mock.calls.map(([config]) => config.headers.Authorization);
    expect(sent).toEqual(['Bearer id-token-una', 'Bearer id-token-bo']);
    expect(clientRequests).toEqual([una, bo]);
  });

  it('answers login_expired, never an anonymous call, when the person has no id token', async () => {
    const { request, run } = setup(true);

    const [result] = await run(person('u1'), [search('c1')]);

    expect(JSON.parse(result.content as string)).toMatchObject({
      ok: false,
      code: 'login_expired',
    });
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ['the site is not configured', false, person('u1')],
    ['the call carries no request', true, undefined],
  ])('returns an error result when %s', async (_label, configured, req) => {
    const { request, run } = setup(configured);

    const [result] = await run(req, [search('c1')]);

    expect(result.status).toBe('error');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('site skill save through the tool-execute handler', () => {
  const b64 = (t: string) => Buffer.from(t, 'utf8').toString('base64');
  const SKILL_MD = '---\nname: offers\ndescription: Use for offers\n---\nBody\n';
  const saveCall = (id: string): ToolCallRequest =>
    ({
      id,
      name: 'skills_site_save',
      args: { folder: '/mnt/data/offers' },
      codeSessionContext: { session_id: 'run-session-7', files: [{ id: 'f1', name: 'a' }] },
    }) as unknown as ToolCallRequest;

  const sandbox = () =>
    jest.fn(async ({ code }: { code: string }) => ({
      stdout: code.includes('PATHS =')
        ? JSON.stringify({ files: [['SKILL.md', b64(SKILL_MD)]] })
        : JSON.stringify({ files: [['SKILL.md', Buffer.byteLength(SKILL_MD)]] }),
      stderr: '',
    }));

  it("posts the folder to /skills/import with the person's own token, inside this run's sandbox session", async () => {
    const exec = sandbox();
    const una = person('u1');
    const request = jest.fn(
      async (_config: { url: string; headers: { Authorization: string } }) => ({
        status: 201,
        data: { ...summary, files: [] },
      }),
    );
    const loadTools: ToolExecuteOptions['loadTools'] = jest.fn(async () => ({
      loadedTools: [] as never[],
      configurable: { req: una, codeEnvAvailable: true },
    }));
    const handler = createToolExecuteHandler({
      loadTools,
      execSandboxCommand: exec,
      siteSkills: {
        siteUrl: SITE,
        getClient: () =>
          createSkillsSiteClient({
            apiUrl: API,
            http: { request } as never,
            getIdToken: async () => 'id-token-una',
          }),
      },
    });
    const [result] = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
      handler.handle('on_tool_execute', {
        toolCalls: [saveCall('s1')],
        resolve,
        reject,
      } as ToolExecuteBatchRequest);
    });

    expect(result.status).toBe('success');
    expect(JSON.parse(result.content as string)).toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0].url).toBe(`${API}/skills/import`);
    expect(request.mock.calls[0][0].headers.Authorization).toBe('Bearer id-token-una');
    expect(exec).toHaveBeenCalled();
    for (const [params] of exec.mock.calls) {
      expect(params).toMatchObject({
        session_id: 'run-session-7',
        files: [{ id: 'f1', name: 'a' }],
        req: una,
      });
    }
  });

  const wired = (configurable: Record<string, unknown>, exec: jest.Mock, request: jest.Mock) =>
    createToolExecuteHandler({
      loadTools: jest.fn(async () => ({ loadedTools: [] as never[], configurable })),
      execSandboxCommand: exec,
      siteSkills: {
        siteUrl: SITE,
        getClient: () =>
          createSkillsSiteClient({
            apiUrl: API,
            http: { request } as never,
            getIdToken: async () => 'id-token-una',
          }),
      },
    });
  const dispatch = (handler: ReturnType<typeof wired>, toolCalls: unknown[]) =>
    new Promise<ToolExecuteResult[]>((resolve, reject) => {
      handler.handle('on_tool_execute', { toolCalls, resolve, reject } as ToolExecuteBatchRequest);
    });
  const updateArgs = { id: 'u1~offers', name: 'offers', folder: '/mnt/data/offers' };

  it.each([
    ['save', 'skills_site_save', { folder: '/mnt/data/offers' }],
    ['update', 'skills_site_update', updateArgs],
  ])(
    'refuses %s without code execution, touching neither sandbox nor site',
    async (_l, name, args) => {
      const exec = sandbox();
      const request = jest.fn();
      const handler = wired(
        { req: person('u1', APPROVAL_ON), codeEnvAvailable: false },
        exec,
        request,
      );
      const [result] = await dispatch(handler, [{ id: 'x1', name, args }]);
      expect(result.status).toBe('error');
      expect(exec).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    },
  );

  it("sends an update as PUT /skills/{id} with the person's token and the folder's files when tool approval is on", async () => {
    const exec = sandbox();
    const full = { ...summary, files: [{ path: 'SKILL.md', content: 'old', binary: false }] };
    const request = jest.fn(
      async (_config: { method: string; url: string; headers: { Authorization: string } }) => ({
        status: 200,
        data: full,
      }),
    );
    const handler = wired(
      { req: person('u1', APPROVAL_ON), codeEnvAvailable: true },
      exec,
      request,
    );
    const [result] = await dispatch(handler, [
      {
        id: 'u1',
        name: 'skills_site_update',
        args: updateArgs,
        codeSessionContext: { session_id: 'run-session-7', files: [] },
      },
    ]);

    expect(JSON.parse(result.content as string)).toMatchObject({
      ok: true,
      skill: { id: 'u1~offers', name: 'offers' },
    });
    const puts = request.mock.calls.filter(([c]) => c.method === 'PUT');
    expect(puts).toHaveLength(1);
    expect(puts[0][0].url).toBe(`${API}/skills/${encodeURIComponent('u1~offers')}`);
    expect(puts[0][0].headers.Authorization).toBe('Bearer id-token-una');
    expect((puts[0][0] as unknown as { data: unknown }).data).toMatchObject({
      files: [{ path: 'SKILL.md', content: SKILL_MD, binary: false }],
    });
  });

  it.each([
    ['update', 'skills_site_update', updateArgs],
    ['share', 'skills_site_share', { ...updateArgs, sharing: { level: 'public' } }],
    ['restore', 'skills_site_restore', { id: 'u1~offers', name: 'offers', versionId: 'v1' }],
  ])(
    'refuses %s when tool approval is off or missing, touching neither sandbox nor site',
    async (_l, name, args) => {
      for (const config of [{}, { endpoints: { agents: { toolApproval: { enabled: false } } } }]) {
        const exec = sandbox();
        const request = jest.fn();
        const handler = wired({ req: person('u1', config), codeEnvAvailable: true }, exec, request);
        const [result] = await dispatch(handler, [{ id: 'x1', name, args }]);
        expect(result.status).toBe('error');
        expect(exec).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
      }
    },
  );

  it('returns an error result when the sandbox exec is not wired', async () => {
    const { request, run } = setup(true);
    const [result] = await run(person('u1'), [saveCall('s2')]);
    expect(result.status).toBe('error');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('site skill share, versions and restore through the tool-execute handler', () => {
  type Sent = { method: string; url: string; headers: { Authorization: string }; data?: unknown };
  const full = { ...summary, files: [{ path: 'SKILL.md', content: 'old', binary: false }] };
  const versions = [
    { id: 'v1', savedAt: '2026-11-30T10:00:00Z', savedByDisplayName: 'Una', cause: 'save' },
  ];
  const ident = { id: 'u1~offers', name: 'offers' };

  // No sandbox is wired and code execution is off: none of the three may need one.
  const run = async (name: string, args: unknown, replies: unknown[]) => {
    const request = jest.fn(async (_config: Sent) => ({
      status: 200,
      data: replies.shift(),
    }));
    const handler = createToolExecuteHandler({
      loadTools: jest.fn(async () => ({
        loadedTools: [] as never[],
        configurable: { req: person('u1', APPROVAL_ON), codeEnvAvailable: false },
      })),
      siteSkills: {
        siteUrl: SITE,
        getClient: () =>
          createSkillsSiteClient({
            apiUrl: API,
            http: { request } as never,
            getIdToken: async () => 'id-token-una',
          }),
      },
    });
    const [result] = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
      handler.handle('on_tool_execute', {
        toolCalls: [{ id: 't1', name, args }],
        resolve,
        reject,
      } as ToolExecuteBatchRequest);
    });
    return { result, sent: request.mock.calls.map(([c]) => c) };
  };

  it('shares by group name: PUT /skills/{id}/sharing with the group id and the persons token', async () => {
    const shared = { ...full, sharing: { level: 'groups', groups: ['g1'] } };
    const { result, sent } = await run(
      'skills_site_share',
      { ...ident, sharing: { level: 'groups', groups: ['Sales'] } },
      [full, [{ id: 'g1', name: 'Sales' }], shared],
    );
    expect(result.status).toBe('success');
    expect(JSON.parse(result.content as string)).toMatchObject({
      ok: true,
      skill: { id: 'u1~offers', sharing: { level: 'groups' } },
    });
    const put = sent.find((c) => c.method === 'PUT');
    expect(put?.url).toBe(`${API}/skills/${encodeURIComponent('u1~offers')}/sharing`);
    expect(put?.data).toEqual({ level: 'groups', groups: ['g1'] });
    expect(put?.headers.Authorization).toBe('Bearer id-token-una');
  });

  it('lists versions: GET /skills/{id}/versions', async () => {
    const { result, sent } = await run('skills_site_versions', ident, [full, versions]);
    expect(JSON.parse(result.content as string)).toEqual({ ok: true, versions });
    expect(sent[1].url).toBe(`${API}/skills/${encodeURIComponent('u1~offers')}/versions`);
  });

  it('restores: POST /skills/{id}/restore with the version id', async () => {
    const { result, sent } = await run('skills_site_restore', { ...ident, versionId: 'v1' }, [
      full,
      full,
    ]);
    expect(JSON.parse(result.content as string)).toMatchObject({ ok: true });
    expect(sent[1].method).toBe('POST');
    expect(sent[1].data).toEqual({ versionId: 'v1' });
  });
});

describe('site skill activate through the tool-execute handler', () => {
  const full = { ...summary, files: [{ path: 'SKILL.md', content: 'body', binary: false }] };
  const call = {
    id: 't1',
    name: 'skills_site_activate',
    args: { id: 'u1~offers', name: 'offers' },
  };

  // Tool approval and code execution are both off: activate needs neither.
  const run = async (withCopy: boolean) => {
    const request = jest.fn(async () => ({ status: 200, data: full }));
    const upsert = jest.fn(async (_p: { authorId: string; siteSkillId: string }) => ({
      _id: 'copy-1',
    }));
    const updateUser = jest.fn(async (_id: string, _data: unknown) => null);
    const canView = jest.fn(async () => true);
    const handler = createToolExecuteHandler({
      loadTools: jest.fn(async () => ({
        loadedTools: [] as never[],
        configurable: { req: person('u1'), codeEnvAvailable: false },
      })),
      siteSkills: {
        siteUrl: SITE,
        getClient: () =>
          createSkillsSiteClient({
            apiUrl: API,
            http: { request } as never,
            getIdToken: async () => 'id-token-una',
          }),
        copy: withCopy
          ? {
              canViewSkill: canView,
              deps: {
                findSiteSkillCopy: async () => null,
                upsertSiteSkillCopy: upsert,
                findFeedSkillBySiteId: async () => null,
                getUserById: async () => ({ skillStates: { other: false } }),
                updateUser,
              },
            }
          : undefined,
      },
    });
    const [result] = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
      handler.handle('on_tool_execute', {
        toolCalls: [call],
        resolve,
        reject,
      } as ToolExecuteBatchRequest);
    });
    return { result, request, upsert, updateUser };
  };

  it('copies the site skill for the signed-in person and turns it on, with no approval or code env', async () => {
    const { result, upsert, updateUser } = await run(true);
    expect(result.status).toBe('success');
    expect(JSON.parse(result.content as string)).toMatchObject({
      ok: true,
      skill: { id: 'u1~offers', active: true },
    });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ authorId: 'u1', siteSkillId: 'u1~offers' }),
    );
    expect(updateUser).toHaveBeenCalledWith('u1', {
      skillStates: { other: false, 'copy-1': true },
    });
  });

  it('returns an error result, without calling the site, when the copy store is not wired', async () => {
    const { result, request } = await run(false);
    expect(result.status).toBe('error');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('site skill versions with tool approval off', () => {
  it('still reaches GET /skills/{id}/versions and returns ok', async () => {
    const full = { ...summary, files: [{ path: 'SKILL.md', content: 'old', binary: false }] };
    const versions = [
      { id: 'v1', savedAt: '2026-11-30T10:00:00Z', savedByDisplayName: 'Una', cause: 'save' },
    ];
    const replies: unknown[] = [full, versions];
    const request = jest.fn(async (_c: { method: string; url: string }) => ({
      status: 200,
      data: replies.shift(),
    }));
    const handler = createToolExecuteHandler({
      loadTools: jest.fn(async () => ({
        loadedTools: [] as never[],
        configurable: { req: person('u1', {}), codeEnvAvailable: false },
      })),
      siteSkills: {
        siteUrl: SITE,
        getClient: () =>
          createSkillsSiteClient({
            apiUrl: API,
            http: { request } as never,
            getIdToken: async () => 'id-token-una',
          }),
      },
    });
    const [result] = await new Promise<ToolExecuteResult[]>((resolve, reject) => {
      handler.handle('on_tool_execute', {
        toolCalls: [
          { id: 't1', name: 'skills_site_versions', args: { id: 'u1~offers', name: 'offers' } },
        ],
        resolve,
        reject,
      } as ToolExecuteBatchRequest);
    });
    expect(JSON.parse(result.content as string)).toEqual({ ok: true, versions });
    expect(request.mock.calls[1][0]).toMatchObject({
      method: 'GET',
      url: `${API}/skills/${encodeURIComponent('u1~offers')}/versions`,
    });
  });
});
