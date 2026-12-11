import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentDetail } from './agents.helpers';
import { cleanupAgent, uniqueAgentName } from './agents.helpers';
import { MOCK_ENDPOINTS, getAccessToken, requestJson } from './helpers';

const CALL_TIMEOUT_MS = 30_000;
const STORAGE_STATE = 'e2e/storageState.json';

type Door = 'chat' | 'responses';
type RemoteReply = { status: number; text: string };

const DOOR_PATHS: Record<Door, string> = {
  chat: '/api/agents/v1/chat/completions',
  responses: '/api/agents/v1/responses',
};

async function createAgent(
  page: Page,
  token: string,
  name: string,
  subagents?: AgentDetail['subagents'],
): Promise<AgentDetail> {
  return requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name,
      description: 'Playwright verification of subagents reached through the remote API.',
      instructions: 'Follow the test request exactly.',
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
      subagents,
    },
  });
}

async function createRemoteKey(page: Page, token: string): Promise<string> {
  const created = await requestJson<{ key: string }>(page, {
    path: '/api/api-keys',
    token,
    method: 'POST',
    body: { name: uniqueAgentName('E2E Remote Key') },
  });
  return created.key;
}

/** Joins the text deltas of an SSE body, so a result streamed twice counts twice. */
function streamedText(door: Door, body: string): string {
  let text = '';
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:') || line.includes('[DONE]')) {
      continue;
    }
    const event = JSON.parse(line.slice('data:'.length)) as {
      type?: string;
      delta?: string;
      choices?: Array<{ delta?: { content?: string } }>;
    };
    if (door === 'chat') {
      text += event.choices?.[0]?.delta?.content ?? '';
    } else if (event.type === 'response.output_text.delta') {
      text += event.delta ?? '';
    }
  }
  return text;
}

function storedText(door: Door, body: string): string {
  const json = JSON.parse(body) as {
    choices?: Array<{ message?: { content?: string } }>;
    output?: Array<{ content?: Array<{ text?: string }> }>;
  };
  if (door === 'chat') {
    return json.choices?.[0]?.message?.content ?? '';
  }
  return (json.output ?? [])
    .flatMap((item) => item.content ?? [])
    .map((part) => part.text ?? '')
    .join('');
}

async function callAgent(
  page: Page,
  params: { key: string; door: Door; agentId: string; prompt: string; stream: boolean },
): Promise<RemoteReply> {
  const { key, door, agentId, prompt, stream } = params;
  const body =
    door === 'chat'
      ? { model: agentId, messages: [{ role: 'user', content: prompt }], stream }
      : { model: agentId, input: prompt, stream };
  const response = await page.request.post(DOOR_PATHS[door], {
    headers: { Authorization: `Bearer ${key}` },
    data: body,
    timeout: CALL_TIMEOUT_MS,
  });
  const raw = await response.text();
  if (!response.ok()) {
    return { status: response.status(), text: raw };
  }
  return {
    status: response.status(),
    text: stream ? streamedText(door, raw) : storedText(door, raw),
  };
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

const DOORS: Door[] = ['chat', 'responses'];

test.describe('remote agent calls and subagents', () => {
  let key: string;
  let childId: string;
  let parentId: string;
  let loneId: string;
  const label = `remote-${Date.now()}`;

  test.beforeAll(async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, storageState: STORAGE_STATE });
    const page = await context.newPage();
    await page.goto('/c/new');
    const token = await getAccessToken(page);
    key = await createRemoteKey(page, token);
    const child = await createAgent(page, token, uniqueAgentName('E2E Remote Child'));
    childId = child.id;
    const parent = await createAgent(page, token, uniqueAgentName('E2E Remote Parent'), {
      enabled: true,
      allowSelf: false,
      agent_ids: [child.id],
    });
    parentId = parent.id;
    loneId = (await createAgent(page, token, uniqueAgentName('E2E Remote Lone'))).id;
    await context.close();
  });

  test.afterAll(async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, storageState: STORAGE_STATE });
    const page = await context.newPage();
    await page.goto('/c/new');
    for (const id of [parentId, childId, loneId]) {
      await cleanupAgent(page, id);
    }
    await context.close();
  });

  for (const door of DOORS) {
    for (const stream of [false, true]) {
      const mode = stream ? 'streaming' : 'non-streaming';

      test(`control: ${door} ${mode} call to an agent without helpers answers`, async ({
        page,
      }) => {
        test.setTimeout(60_000);
        const reply = await callAgent(page, {
          key,
          door,
          agentId: loneId,
          prompt: 'Say hello.',
          stream,
        });
        expect(reply.status, reply.text).toBe(200);
        expect(reply.text.length, 'agent without helpers returned no text').toBeGreaterThan(0);
      });

      test(`${door} ${mode} call runs the listed helper once`, async ({ page }) => {
        test.setTimeout(60_000);
        const expected = `E2E subagent streamed result ${label}-${door}-${mode}`;
        const reply = await callAgent(page, {
          key,
          door,
          agentId: parentId,
          prompt: `E2E_SUBAGENT_RESULT:${childId}:${label}-${door}-${mode}`,
          stream,
        });
        expect(reply.status, reply.text).toBe(200);
        expect(occurrences(reply.text, expected), 'listed helper did not run').toBe(1);
      });
    }
  }
});
