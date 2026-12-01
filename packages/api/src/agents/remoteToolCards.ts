import { logger } from '@librechat/data-schemas';
import { GraphEvents, StepTypes } from '@librechat/agents';
import type { EventHandler, StandardGraph } from '@librechat/agents';

/** Wire contract v1: a tool event is ONE text delta `MARK + "tc:" + JSON + MARK`. */
export const REMOTE_TOOL_CARD_MARK = '␞';
/** `[\s\S]`, not `.`: tool output may hold U+2028/U+2029, which `.` does not match. */
const MARKER_RE = /␞tc:(\{[\s\S]*?\})␞/g;
/** A marker is at most a few KB; anything longer is not a marker and is released as text. */
const MAX_HELD = 64_000;

type Meta = Record<string, unknown> | undefined;
type Part = { type?: string; text?: string; [key: string]: unknown };
type Marker = { v: 1; t: 'start' | 'end'; id: string; name: string } & Record<string, unknown>;

/** The slice of the agents graph this module drives. */
export type RemoteToolCardGraph = Pick<
  StandardGraph,
  | 'getStepKey'
  | 'getStepIdByKey'
  | 'getRunStep'
  | 'dispatchRunStep'
  | 'dispatchMessageDelta'
  | 'closeRunStep'
  | 'recordStepCompletion'
  | 'toolCallStepIds'
  | 'messageIdsByStepKey'
  | 'handlerRegistry'
>;

const isText = (p: Part): p is Part & { text: string } =>
  p.type === 'text' && typeof p.text === 'string';
const isMarked = (p: Part) => isText(p) && p.text.includes(REMOTE_TOOL_CARD_MARK);
const stripMark = (text: string) => text.split(REMOTE_TOOL_CARD_MARK).join('');

function parseMarker(json: string): Marker | null {
  try {
    const m = JSON.parse(json) as Marker;
    const ok = m?.v === 1 && (m.t === 'start' || m.t === 'end') && typeof m.id === 'string';
    return ok ? m : null;
  } catch {
    return null;
  }
}

/**
 * Splits text into ordered text / valid-marker items (invalid markers are dropped). An unfinished
 * marker at the end (a MARK with no closing MARK yet) comes back as `held`; stray MARKs are removed.
 */
function split(text: string): { items: Array<string | Marker>; held: string } {
  const items: Array<string | Marker> = [];
  let last = 0;
  for (const m of text.matchAll(MARKER_RE)) {
    items.push(stripMark(text.slice(last, m.index)));
    const marker = parseMarker(m[1]);
    if (marker) {
      items.push(marker);
    }
    last = m.index + m[0].length;
  }
  let tail = text.slice(last);
  let held = '';
  const open = tail.indexOf(REMOTE_TOOL_CARD_MARK);
  if (open !== -1 && tail.length - open <= MAX_HELD) {
    held = tail.slice(open);
    tail = tail.slice(0, open);
  }
  items.push(stripMark(tail));
  return { items, held };
}

async function start(graph: RemoteToolCardGraph, m: Marker, metadata: Meta): Promise<void> {
  const stepKey = graph.getStepKey(metadata);
  await graph.dispatchRunStep(
    stepKey,
    {
      type: StepTypes.TOOL_CALLS,
      tool_calls: [{ id: m.id, name: m.name, args: m.args ?? {}, type: 'tool_call' }],
    } as Parameters<RemoteToolCardGraph['dispatchRunStep']>[1],
    metadata,
  );
  /** Text after the card needs its own message step: the lib sends deltas to the latest step of the key. */
  await graph.dispatchRunStep(
    stepKey,
    {
      type: StepTypes.MESSAGE_CREATION,
      message_creation: { message_id: graph.messageIdsByStepKey.get(stepKey) ?? '' },
    },
    metadata,
  );
}

/** Completes the card the way the lib's ToolNode error path does (`handleToolCallErrorStatic`). */
async function end(graph: RemoteToolCardGraph, m: Marker, metadata: Meta): Promise<void> {
  const stepId = graph.toolCallStepIds.get(m.id);
  const runStep = stepId ? graph.getRunStep(stepId) : undefined;
  if (!stepId || !runStep) {
    return;
  }
  const details = runStep.stepDetails as { tool_calls?: Array<{ id?: string; args?: unknown }> };
  const args = details.tool_calls?.find((tc) => tc.id === m.id)?.args ?? {};
  await graph.handlerRegistry?.getHandler(GraphEvents.ON_RUN_STEP_COMPLETED)?.handle(
    GraphEvents.ON_RUN_STEP_COMPLETED,
    {
      result: {
        id: stepId,
        index: runStep.index,
        type: 'tool_call',
        tool_call: {
          id: m.id,
          name: m.name,
          args: JSON.stringify(args),
          output: typeof m.output === 'string' ? m.output : '',
          progress: 1,
        },
      },
    } as Parameters<EventHandler['handle']>[1],
    metadata,
    graph as StandardGraph,
  );
  if (m.status === 'error') {
    await graph.closeRunStep(stepId, 'failed', { metadata });
  } else {
    await graph.recordStepCompletion(stepId, { toolCallId: m.id, metadata });
  }
}

/**
 * Wraps the ON_MESSAGE_DELTA handler so remote-agent tool markers become native tool-call cards.
 * Built per run (with the handlers), so the held partial marker is per-run state.
 *
 * The lib re-chunks streamed text into word-sized deltas, so one marker spans several deltas: an
 * unfinished one is held until its closing MARK arrives. `data` is mutated in place (the lib reuses
 * the same object for its custom-event path) so no marker text is ever aggregated or emitted.
 * Text before the first marker goes out through `inner`; text after a card goes to the graph's
 * latest step (the message step below the card).
 */
export function withRemoteToolCards<H extends EventHandler | undefined>(inner: H): H {
  if (!inner) {
    return inner;
  }
  let held = '';
  const handle: EventHandler['handle'] = async (event, data, metadata, graph) => {
    const delta = (data as { delta?: { content?: Part[] | string } }).delta;
    const content = delta?.content;
    if (!delta || !Array.isArray(content) || (!held && !content.some(isMarked))) {
      return inner.handle(event, data, metadata, graph);
    }

    const textParts = content.filter(isText);
    const parsed = split(held + textParts.map((p) => p.text).join(''));
    held = parsed.held;
    const first = parsed.items.findIndex((item) => typeof item !== 'string');
    const lead = first < 0 ? parsed.items : parsed.items.slice(0, first);
    const rest = first < 0 ? [] : parsed.items.slice(first);
    const template = textParts[textParts.length - 1] ?? { type: 'text' };

    delta.content = [
      ...content.filter((p) => !isText(p)),
      ...lead
        .filter((t): t is string => typeof t === 'string' && t !== '')
        .map((text) => ({
          ...template,
          text,
        })),
    ];
    if (delta.content.length > 0) {
      await inner.handle(event, data, metadata, graph);
    }
    const cardGraph = graph as RemoteToolCardGraph | undefined;
    if (!cardGraph) {
      return;
    }
    for (const item of rest) {
      /** A card failure must never throw into the model stream; the marker text is already stripped. */
      try {
        if (typeof item !== 'string') {
          await (item.t === 'start' ? start : end)(cardGraph, item, metadata);
        } else if (item) {
          const stepId = cardGraph.getStepIdByKey(cardGraph.getStepKey(metadata));
          await cardGraph.dispatchMessageDelta(
            stepId,
            { content: [{ type: 'text', text: item }] } as Parameters<
              RemoteToolCardGraph['dispatchMessageDelta']
            >[1],
            metadata,
          );
        }
      } catch (error) {
        logger.error('[withRemoteToolCards] card operation failed', error);
      }
    }
  };
  return { ...inner, handle };
}
