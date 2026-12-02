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
