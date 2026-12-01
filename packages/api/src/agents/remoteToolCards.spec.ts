import { createContentAggregator, GraphEvents, StepTypes } from '@librechat/agents';
import type { EventHandler } from '@librechat/agents';
import type { RemoteToolCardGraph } from './remoteToolCards';
import { withRemoteToolCards } from './remoteToolCards';

const M = '␞';
const mark = (o: object) => `${M}tc:${JSON.stringify(o)}${M}`;
const start = (id: string, args = { q: 'x' }) =>
  mark({ v: 1, t: 'start', id, name: 'search_mcp_kb', args });
const end = (id: string, status = 'success', output = 'found it') =>
  mark({ v: 1, t: 'end', id, name: 'search_mcp_kb', status, output });

type Sink = (event: string, data: unknown) => void;
type Step = { id: string; index: number; type: string; stepDetails: unknown };
type TextDelta = { id: string; delta: { content: Array<{ type: string; text: string }> } };

/** Fake graph mirroring the real one: graph-owned step ids/indexes, every event also fed to `sink`. */
function makeGraph(sink: Sink) {
  const steps: Step[] = [];
  const calls: Array<[string, unknown]> = [];
  const completed: unknown[] = [];
  const close = (id: string, status: string) => calls.push(['closed', { id, status }]);
  const toolCallStepIds = new Map<string, string>();
  const fake = {
    getStepKey: () => 'key',
    getStepIdByKey: () => steps[steps.length - 1].id,
    messageIdsByStepKey: new Map([['key', 'msg_1']]),
    toolCallStepIds,
    getRunStep: (id: string) => steps.find((s) => s.id === id),
    dispatchRunStep: async (_key: string, stepDetails: unknown) => {
      const d = stepDetails as { type: string; tool_calls?: Array<{ id: string }> };
      const step = { id: `step_${steps.length}`, index: steps.length, type: d.type, stepDetails };
      steps.push(step);
      d.tool_calls?.forEach((tc) => toolCallStepIds.set(tc.id, step.id));
      calls.push(['runStep', stepDetails]);
      sink(GraphEvents.ON_RUN_STEP, step);
      return step.id;
    },
    dispatchMessageDelta: async (id: string, delta: unknown) => {
      calls.push(['delta', { id, delta }]);
      sink(GraphEvents.ON_MESSAGE_DELTA, { id, delta });
    },
    closeRunStep: async (id: string, status: string) => close(id, status),
    recordStepCompletion: async (id: string) => close(id, 'completed'),
    handlerRegistry: {
      getHandler: () => ({
        handle: (_e: string, data: unknown) => {
          completed.push(data);
          sink(GraphEvents.ON_RUN_STEP_COMPLETED, data);
        },
      }),
    },
  };
  steps.push({ id: 'step_msg0', index: 0, type: StepTypes.MESSAGE_CREATION, stepDetails: {} });
  sink(GraphEvents.ON_RUN_STEP, steps[0]);
  return { graph: fake as unknown as RemoteToolCardGraph, calls, completed };
}

/**
 * A wrapped handler over a fake graph. `shown` logs, in order, all text that reaches the user:
 * through the inner handler (before a card) or as a graph delta (after a card).
 */
function setup(sink: Sink = () => undefined) {
  const shown: string[] = [];
  const { graph, calls, completed } = makeGraph((event, data) => {
    if (event === GraphEvents.ON_MESSAGE_DELTA) {
      shown.push(...(data as TextDelta).delta.content.map((p) => p.text));
    }
    sink(event, data);
  });
  const handler = withRemoteToolCards({
    handle: async (event: string, data: unknown) => {
      shown.push(...(data as TextDelta).delta.content.map((p) => p.text));
      sink(event, data);
    },
  } as EventHandler);
  const feed = async (text: string) => {
    /** The lib targets the latest step of the key. */
    const data: TextDelta = {
      id: graph.getStepIdByKey('key'),
      delta: { content: [{ type: 'text', text }] },
    };
    await handler.handle(GraphEvents.ON_MESSAGE_DELTA, data as never, {}, graph as never);
    return data;
  };
  return { graph, calls, completed, shown, feed };
}

describe('withRemoteToolCards', () => {
  it('passes plain text through untouched', async () => {
    const { calls, shown, feed } = setup();
    await feed('hello');
    expect(shown).toEqual(['hello']);
    expect(calls).toHaveLength(0);
  });

  it('start: strips marker, dispatches tool_calls step then a message step, emits nothing', async () => {
    const { calls, shown, feed } = setup();
    const data = await feed(start('t1'));
    expect(shown).toEqual([]);
    expect(data.delta.content).toEqual([]);
    expect(calls[0]).toEqual([
      'runStep',
      {
        type: 'tool_calls',
        tool_calls: [{ id: 't1', name: 'search_mcp_kb', args: { q: 'x' }, type: 'tool_call' }],
      },
    ]);
    expect(calls[1]).toEqual([
      'runStep',
      { type: 'message_creation', message_creation: { message_id: 'msg_1' } },
    ]);
  });

  it('end: sends completed event with name, args from the run step, output, progress 1', async () => {
    const { calls, completed, feed } = setup();
    await feed(start('t1'));
    await feed(end('t1'));
    expect(completed).toEqual([
      {
        result: expect.objectContaining({
          id: 'step_1',
          index: 1,
          type: 'tool_call',
          tool_call: {
            id: 't1',
            name: 'search_mcp_kb',
            args: '{"q":"x"}',
            output: 'found it',
            progress: 1,
          },
        }),
      },
    ]);
    expect(calls).toContainEqual(['closed', { id: 'step_1', status: 'completed' }]);
  });

  it('end with status error closes the step as failed', async () => {
    const { calls, feed } = setup();
    await feed(start('t1'));
    await feed(end('t1', 'error', 'boom'));
    expect(calls).toContainEqual(['closed', { id: 'step_1', status: 'failed' }]);
  });

  it('drops bad JSON and unknown v/t markers, keeps surrounding text', async () => {
    const { calls, shown, feed } = setup();
    const bad = `${M}tc:{nope}${M}`;
    const v2 = mark({ v: 2, t: 'start', id: 'a', name: 'n' });
    const t = mark({ v: 1, t: 'zzz', id: 'a', name: 'n' });
    await feed(`a${bad}b${v2}c${t}`);
    expect(shown.join('')).toBe('abc');
    expect(calls).toHaveLength(0);
  });

  it('text around a marker: before stays on the current step, after goes below the card', async () => {
    const { calls, shown, feed } = setup();
    await feed(`before${start('t1')}after`);
    expect(shown).toEqual(['before', 'after']);
    expect(calls.map((c) => c[0])).toEqual(['runStep', 'runStep', 'delta']);
    expect(calls[2][1]).toMatchObject({ id: 'step_2' });
  });

  it('a marker split across many deltas (the lib re-chunks text) still becomes one card', async () => {
    const { calls, completed, shown, feed } = setup();
    const stream = `Looking. ${start('t1')}${end('t1')}Done.`;
    for (let i = 0; i < stream.length; i += 5) {
      await feed(stream.slice(i, i + 5));
    }
    expect(shown.join('')).toBe('Looking. Done.');
    expect(calls.filter((c) => c[0] === 'runStep')).toHaveLength(2);
    expect(completed).toHaveLength(1);
  });

  it('a marker whose output holds U+2028/U+2029 still becomes a card', async () => {
    const { completed, shown, feed } = setup();
    await feed(start('t1'));
    await feed(`${end('t1', 'success', 'a b c')}after`);
    expect(completed).toHaveLength(1);
    expect(shown.join('')).toBe('after');
  });

  it('a stray MARK held from an earlier delta never reaches the user', async () => {
    const { shown, feed } = setup();
    await feed(`x${M} b`);
    await feed(start('t1'));
    expect(shown.join('')).not.toContain(M);
  });

  it('a stray MARK without a marker is released as text, never held forever', async () => {
    const { shown, feed } = setup();
    await feed(`a${M}tc:{"x":1}`);
    await feed('y'.repeat(70_000));
    const text = shown.join('');
    expect(text.startsWith('atc:{"x":1}yyy')).toBe(true);
    expect(text).not.toContain(M);
  });

  it('a throwing graph never propagates and the marker text is still stripped', async () => {
    const { graph, feed } = setup();
    graph.getStepKey = () => {
      throw new Error('Missing metadata');
    };
    const data = await feed(start('t1'));
    expect(data.delta.content).toEqual([]);
  });

  describe('integration with the real content aggregator', () => {
    const run = async (texts: string[]) => {
      const { contentParts, aggregateContent } = createContentAggregator();
      const { feed } = setup((event, data) => aggregateContent({ event, data } as never));
      for (const text of texts) {
        await feed(text);
      }
      /** Empty message steps leave holes; client.js persists `contentParts.filter((p) => p != null)`. */
      return (
        contentParts as Array<
          { type: string; text?: string; tool_call?: Record<string, unknown> } | undefined
        >
      ).filter((p) => p != null);
    };

    it('persists [text, tool_call with output, text]', async () => {
      const parts = await run(['Let me look.', start('t1'), end('t1'), 'Done.']);
      expect(parts.map((p) => p.type)).toEqual(['text', 'tool_call', 'text']);
      expect(parts[0].text).toBe('Let me look.');
      expect(parts[1].tool_call).toMatchObject({ id: 't1', output: 'found it', progress: 1 });
      expect(parts[2].text).toBe('Done.');
      expect(JSON.stringify(parts)).not.toContain(M);
    });

    it('tool-first, parallel starts, reverse ends persist [tool_call, tool_call, text]', async () => {
      const parts = await run([
        start('t1'),
        start('t2'),
        end('t2', 'success', 'two'),
        end('t1', 'success', 'one'),
        'Done.',
      ]);
      expect(parts.every((p) => p.type !== 'text' || p.text)).toBe(true);
      expect(parts.map((p) => p.type)).toEqual(['tool_call', 'tool_call', 'text']);
      expect(parts[2].text).toBe('Done.');
    });
  });
});
