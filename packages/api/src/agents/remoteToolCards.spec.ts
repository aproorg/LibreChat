import { createContentAggregator, GraphEvents, StepTypes } from '@librechat/agents';
import type { RemoteToolCardGraph } from './remoteToolCards';
import { handleRemoteToolCards } from './remoteToolCards';

const M = '␞';
const mark = (o: object) => `${M}tc:${JSON.stringify(o)}${M}`;
const start = (id: string, args = { q: 'x' }) =>
  mark({ v: 1, t: 'start', id, name: 'search_mcp_kb', args });
const end = (id: string, status = 'success', output = 'found it') =>
  mark({ v: 1, t: 'end', id, name: 'search_mcp_kb', status, output });

type Step = { id: string; index: number; type: string; status?: string; stepDetails: unknown };

/** Fake graph mirroring the real one: graph-owned step ids/indexes, every event also fed to `sink`. */
function makeGraph(sink: (event: string, data: unknown) => void) {
  const steps: Step[] = [];
  const calls: Array<[string, unknown]> = [];
  const completed: unknown[] = [];
  const graph: RemoteToolCardGraph = {
    getStepKey: () => 'key',
    getStepIdByKey: () => steps[steps.length - 1].id,
    messageIdsByStepKey: new Map([['key', 'msg_1']]),
    toolCallStepIds: new Map(),
    getRunStep: (id) => steps.find((s) => s.id === id),
    dispatchRunStep: async (_key, stepDetails) => {
      const d = stepDetails as { type: string; tool_calls?: Array<{ id: string }> };
      const step = { id: `step_${steps.length}`, index: steps.length, type: d.type, stepDetails };
      steps.push(step);
      d.tool_calls?.forEach((tc) => graph.toolCallStepIds.set(tc.id, step.id));
      calls.push(['runStep', stepDetails]);
      sink(GraphEvents.ON_RUN_STEP, step);
      return step.id;
    },
    dispatchMessageDelta: async (id, delta) => {
      calls.push(['delta', { id, delta }]);
      sink(GraphEvents.ON_MESSAGE_DELTA, { id, delta });
    },
    closeRunStep: async (id, status) => {
      calls.push(['closed', { id, status }]);
      return true;
    },
    recordStepCompletion: async (id) => {
      calls.push(['closed', { id, status: 'completed' }]);
    },
    handlerRegistry: {
      getHandler: () => ({
        handle: (_e, data) => {
          completed.push(data);
          sink(GraphEvents.ON_RUN_STEP_COMPLETED, data);
        },
      }),
    },
  };
  steps.push({ id: 'step_msg0', index: 0, type: StepTypes.MESSAGE_CREATION, stepDetails: {} });
  sink(GraphEvents.ON_RUN_STEP, steps[0]);
  return { graph, calls, completed, steps };
}

const textDelta = (text: string) => ({
  id: 'step_msg0',
  delta: { content: [{ type: 'text', text }] },
});

async function feed(graph: RemoteToolCardGraph, text: string, emitted: unknown[] = []) {
  const data = textDelta(text);
  await handleRemoteToolCards(data, {}, graph, async () => {
    emitted.push(JSON.parse(JSON.stringify(data)));
  });
  return { data, emitted };
}

describe('handleRemoteToolCards', () => {
  it('passes plain text through untouched', async () => {
    const { graph, calls } = makeGraph(() => undefined);
    const { emitted } = await feed(graph, 'hello');
    expect(emitted).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it('start: strips marker, dispatches tool_calls step then a message step, emits nothing', async () => {
    const { graph, calls } = makeGraph(() => undefined);
    const { data, emitted } = await feed(graph, start('t1'));
    expect(emitted).toHaveLength(0);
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

  it('end: sends completed event with name, args, output, progress 1', async () => {
    const { graph, calls, completed } = makeGraph(() => undefined);
    await feed(graph, start('t1'));
    await feed(graph, end('t1'));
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
    const { graph, calls } = makeGraph(() => undefined);
    await feed(graph, start('t1'));
    await feed(graph, end('t1', 'error', 'boom'));
    expect(calls).toContainEqual(['closed', { id: 'step_1', status: 'failed' }]);
  });

  it('drops bad JSON and unknown v/t markers, keeps surrounding text', async () => {
    const { graph, calls } = makeGraph(() => undefined);
    const bad = `${M}tc:{nope}${M}`;
    const v2 = mark({ v: 2, t: 'start', id: 'a', name: 'n' });
    const t = mark({ v: 1, t: 'zzz', id: 'a', name: 'n' });
    const { data, emitted } = await feed(graph, `a${bad}b${v2}c${t}`);
    expect(data.delta.content.map((p: { text: string }) => p.text).join('')).toBe('abc');
    expect(emitted).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it('text around a marker: before stays on the current step, after goes below the card', async () => {
    const { graph, calls } = makeGraph(() => undefined);
    const { emitted } = await feed(graph, `before${start('t1')}after`);
    expect(emitted[0]).toMatchObject({ delta: { content: [{ text: 'before' }] } });
    expect(calls.map((c) => c[0])).toEqual(['runStep', 'runStep', 'delta']);
    expect(calls[2][1]).toMatchObject({ id: 'step_2' });
  });

  it('a marker split across many deltas (the lib re-chunks text) still becomes one card', async () => {
    const { graph, calls, completed } = makeGraph(() => undefined);
    const stream = `Looking. ${start('t1')}${end('t1')}Done.`;
    /** Text reaches the user two ways (emit, or graph delta after a card); log both in order. */
    const shown: string[] = [];
    const dispatch = graph.dispatchMessageDelta;
    graph.dispatchMessageDelta = async (id, delta, meta) => {
      shown.push((delta as { content: Array<{ text: string }> }).content[0].text);
      return dispatch(id, delta, meta);
    };
    for (let i = 0; i < stream.length; i += 5) {
      const data = textDelta(stream.slice(i, i + 5));
      await handleRemoteToolCards(data, {}, graph, async () => {
        shown.push(...data.delta.content.map((p) => p.text));
      });
    }
    expect(shown.join('')).toBe('Looking. Done.');
    expect(calls.filter((c) => c[0] === 'runStep')).toHaveLength(2);
    expect(completed).toHaveLength(1);
  });

  it('a marker whose output holds U+2028/U+2029 still becomes a card', async () => {
    const { graph, completed } = makeGraph(() => undefined);
    await feed(graph, start('t1'));
    const { emitted } = await feed(graph, `${end('t1', 'success', 'a b c')}after`);
    expect(completed).toHaveLength(1);
    expect(JSON.stringify(emitted)).not.toContain(M);
  });

  it('a stray MARK held from an earlier delta never reaches the user', async () => {
    const { graph } = makeGraph(() => undefined);
    const emitted: unknown[] = [];
    await feed(graph, `x${M} b`, emitted);
    await feed(graph, `${start('t1')}`, emitted);
    expect(JSON.stringify(emitted)).not.toContain(M);
  });

  it('a stray MARK without a marker is released as text, never held forever', async () => {
    const { graph } = makeGraph(() => undefined);
    const emitted: unknown[] = [];
    await feed(graph, `a${M}tc:{"x":1}`, emitted);
    await feed(graph, 'y'.repeat(70_000), emitted);
    const text = (emitted as Array<{ delta: { content: Array<{ text: string }> } }>)
      .flatMap((e) => e.delta.content.map((p) => p.text))
      .join('');
    expect(text.startsWith('atc:{"x":1}yyy')).toBe(true);
    expect(text).not.toContain(M);
  });

  it('a throwing graph never propagates and the marker text is still stripped', async () => {
    const { graph } = makeGraph(() => undefined);
    graph.getStepKey = () => {
      throw new Error('Missing metadata');
    };
    const { data } = await feed(graph, start('t1'));
    expect(data.delta.content).toEqual([]);
  });

  it('integration: real aggregator persists [text, tool_call with output, text]', async () => {
    const { contentParts, aggregateContent } = createContentAggregator();
    const sink = (event: string, data: unknown) => aggregateContent({ event, data } as never);
    const { graph } = makeGraph(sink);
    const emit = async (text: string) => {
      const data = textDelta(text);
      data.id = graph.getStepIdByKey('key'); // the lib targets the latest step of the key
      await handleRemoteToolCards(data, {}, graph, async () =>
        sink(GraphEvents.ON_MESSAGE_DELTA, data),
      );
    };
    await emit('Let me look.');
    await emit(start('t1'));
    await emit(end('t1'));
    await emit('Done.');
    const parts = contentParts as Array<{
      type: string;
      text?: string;
      tool_call?: Record<string, unknown>;
    }>;
    expect(parts.map((p) => p?.type)).toEqual(['text', 'tool_call', 'text']);
    expect(parts[0].text).toBe('Let me look.');
    expect(parts[1].tool_call).toMatchObject({ id: 't1', output: 'found it', progress: 1 });
    expect(parts[2].text).toBe('Done.');
    expect(JSON.stringify(parts)).not.toContain(M);
  });

  it('integration: tool-first, parallel starts, reverse ends persist only [tool_call, tool_call, text] once holes are filtered', async () => {
    const { contentParts, aggregateContent } = createContentAggregator();
    const sink = (event: string, data: unknown) => aggregateContent({ event, data } as never);
    const { graph } = makeGraph(sink);
    const emit = async (text: string) => {
      const data = textDelta(text);
      data.id = graph.getStepIdByKey('key');
      await handleRemoteToolCards(data, {}, graph, async () =>
        sink(GraphEvents.ON_MESSAGE_DELTA, data),
      );
    };
    await emit(start('t1'));
    await emit(start('t2'));
    await emit(end('t2', 'success', 'two'));
    await emit(end('t1', 'success', 'one'));
    await emit('Done.');
    /** Empty message steps leave holes; client.js persists `contentParts.filter((p) => p != null)`. */
    const parts = (contentParts as Array<{ type: string; text?: string } | undefined>).filter(
      (p): p is { type: string; text?: string } => p != null,
    );
    expect(parts.every((p) => p.type !== 'text' || p.text)).toBe(true);
    expect(parts.map((p) => p.type)).toEqual(['tool_call', 'tool_call', 'text']);
    expect(parts[2].text).toBe('Done.');
  });
});
