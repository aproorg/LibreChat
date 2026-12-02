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

function person(id: string) {
  return { user: { id }, config: {} } as unknown as ServerRequest;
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
      configurable: { req: una },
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

  it('returns an error result when the sandbox exec is not wired', async () => {
    const { request, run } = setup(true);
    const [result] = await run(person('u1'), [saveCall('s2')]);
    expect(result.status).toBe('error');
    expect(request).not.toHaveBeenCalled();
  });
});
