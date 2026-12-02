jest.mock('winston', () => ({
  createLogger: jest.fn(() => ({
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  })),
  format: Object.assign(
    jest.fn((fn) => () => ({ transform: fn })),
    {
      combine: jest.fn(),
      colorize: jest.fn(),
      simple: jest.fn(),
      label: jest.fn(),
      timestamp: jest.fn(),
      printf: jest.fn(),
      errors: jest.fn(),
      splat: jest.fn(),
      json: jest.fn(),
    },
  ),
  addColors: jest.fn(),
  transports: { Console: jest.fn(), DailyRotateFile: jest.fn(), File: jest.fn() },
}));

const mockGetProviderConfig = jest.fn();
jest.mock('~/endpoints', () => ({
  getProviderConfig: (...args: unknown[]) => mockGetProviderConfig(...args),
}));

jest.mock('~/files', () => ({
  filterFilesByEndpointConfig: jest.fn(() => []),
  filterFilesByEndpointRuntimeConfig: jest.fn(() => []),
  isLegacyFileUploadUX: jest.fn(() => false),
}));

jest.mock('~/prompts', () => ({ generateArtifactsPrompt: jest.fn(() => null) }));

jest.mock('./resources', () => ({
  primeResources: jest.fn().mockResolvedValue({ attachments: [], tool_resources: undefined }),
}));

import { Types } from 'mongoose';
import { Providers } from '@librechat/agents';
import { EModelEndpoint, SITE_SKILL_TOOLS } from 'librechat-data-provider';
import type { Agent } from 'librechat-data-provider';
import type { ServerRequest } from '~/types';
import type { InitializeAgentDbMethods } from './initialize';
import { initializeAgent } from './initialize';

const SITE_ENV = { SKILLS_API_URL: 'https://api.example.test', SKILLS_SITE_URL: 'https://s.test' };
const SITE_TOOL_NAMES = [SITE_SKILL_TOOLS.search, SITE_SKILL_TOOLS.read];

function build(session?: Record<string, unknown>) {
  const agent = {
    id: 'agent-1',
    model: 'test-model',
    provider: Providers.OPENAI,
    tools: [],
    model_parameters: { model: 'test-model' },
  } as unknown as Agent;
  const req = { user: { id: 'user-1' }, config: {}, session } as unknown as ServerRequest;
  mockGetProviderConfig.mockReturnValue({
    getOptions: jest
      .fn()
      .mockResolvedValue({ llmConfig: { model: 'test-model', maxTokens: 4096 } }),
    overrideProvider: Providers.OPENAI,
  });
  const loadTools = jest.fn().mockResolvedValue({
    tools: [],
    toolContextMap: {},
    dynamicToolContextMap: {},
    userMCPAuthMap: undefined,
    toolRegistry: undefined,
    toolDefinitions: [],
    hasDeferredTools: false,
  });
  const db: InitializeAgentDbMethods = {
    getFiles: jest.fn().mockResolvedValue([]),
    getConvoFiles: jest.fn().mockResolvedValue([]),
    updateFilesUsage: jest.fn().mockResolvedValue([]),
    getUserKey: jest.fn().mockResolvedValue('user-1'),
    getUserKeyValues: jest.fn().mockResolvedValue([]),
    getToolFilesByIds: jest.fn().mockResolvedValue([]),
    listSkillsByAccess: jest.fn().mockResolvedValue({ skills: [], has_more: false, after: null }),
  };
  const run = (extra: { accessibleSkillIds?: Types.ObjectId[] } = {}) =>
    initializeAgent(
      {
        req,
        res: {} as never,
        agent,
        loadTools,
        endpointOption: { endpoint: EModelEndpoint.agents },
        allowedProviders: new Set([Providers.OPENAI]),
        isInitialAgent: true,
        ...extra,
      },
      db,
    );
  return { run };
}

const namesOf = (result: Awaited<ReturnType<typeof initializeAgent>>) =>
  result.toolDefinitions?.map((d) => d.name) ?? [];

describe('initializeAgent — skills-site tools', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.SKILLS_API_URL;
    delete process.env.SKILLS_SITE_URL;
  });
  afterAll(() => {
    process.env = saved;
  });

  it('offers the site tools on a run with no accessible skills and no authoring', async () => {
    Object.assign(process.env, SITE_ENV);
    const result = await build({ openidTokens: { accessToken: 'a' } }).run();
    expect(namesOf(result)).toEqual(expect.arrayContaining(SITE_TOOL_NAMES));
  });

  it('offers the site tools next to the catalog when skills are accessible', async () => {
    Object.assign(process.env, SITE_ENV);
    const result = await build({ openidTokens: { accessToken: 'a' } }).run({
      accessibleSkillIds: [new Types.ObjectId()],
    });
    expect(namesOf(result)).toEqual(expect.arrayContaining(SITE_TOOL_NAMES));
  });

  it('withholds the site tools when the request has no OpenID session token', async () => {
    Object.assign(process.env, SITE_ENV);
    const result = await build({}).run();
    expect(namesOf(result)).not.toContain(SITE_SKILL_TOOLS.search);
    expect(namesOf(result)).not.toContain(SITE_SKILL_TOOLS.read);
  });

  it('withholds the site tools when the skills site is not configured', async () => {
    const result = await build({ openidTokens: { accessToken: 'a' } }).run();
    expect(namesOf(result)).not.toContain(SITE_SKILL_TOOLS.search);
    expect(namesOf(result)).not.toContain(SITE_SKILL_TOOLS.read);
  });
});
