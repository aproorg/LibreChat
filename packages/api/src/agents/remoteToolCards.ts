import { logger } from '@librechat/data-schemas';
import { GraphEvents, StepTypes } from '@librechat/agents';

/** Wire contract v1: a tool event is ONE text delta `MARK + "tc:" + JSON + MARK`. */
export const REMOTE_TOOL_CARD_MARK = '␞';
/** `[\s\S]`, not `.`: tool output may hold U+2028/U+2029, which `.` does not match. */
const MARKER_RE = /␞tc:(\{[\s\S]*?\})␞/g;

type Meta = Record<string, unknown> | undefined;
type Part = { type?: string; text?: string; [key: string]: unknown };
type Delta = { id?: string; delta?: { content?: Part[] | string } };
type Marker = { v: 1; t: 'start' | 'end'; id: string; name: string } & Record<string, unknown>;
type Item = { text: string } | { marker: Marker };

/** The slice of the agents `Graph` this module drives. */
export interface RemoteToolCardGraph {
  getStepKey(metadata: Meta): string;
  getStepIdByKey(stepKey: string): string;
  dispatchRunStep(stepKey: string, details: unknown, metadata?: Meta): Promise<string>;
  dispatchMessageDelta(id: string, delta: unknown, metadata?: Meta): Promise<void>;
  closeRunStep(
    id: string,
    status: 'completed' | 'failed',
    options?: { metadata?: Meta },
  ): Promise<boolean>;
  recordStepCompletion(
    id: string,
    options?: { toolCallId?: string; metadata?: Meta; at?: number },
  ): Promise<void>;
  getRunStep(id: string): { index: number } | undefined;
  toolCallStepIds: Map<string, string>;
  messageIdsByStepKey: Map<string, string>;
  handlerRegistry?: {
    getHandler(event: string): { handle: (...args: unknown[]) => unknown } | undefined;
  };
}

/** Start args per tool id, so the end event can resend name + args with the output. */
const startArgs = new WeakMap<object, Map<string, unknown>>();
/**
 * The lib re-chunks streamed text into word-sized deltas, so one marker spans several deltas.
 * An unfinished marker is held here (per run graph) until its closing MARK arrives.
 */
const heldText = new WeakMap<object, string>();
/** A marker is at most a few KB; anything longer is not a marker and is released as text. */
const MAX_HELD = 64_000;

function parseMarker(json: string): Marker | null {
  try {
    const m = JSON.parse(json) as Marker;
    const ok = m?.v === 1 && (m.t === 'start' || m.t === 'end') && typeof m.id === 'string';
    return ok ? m : null;
  } catch {
    return null;
  }
}

/** Splits text into ordered text / valid-marker items; invalid markers are dropped. */
function split(text: string): Item[] {
  const items: Item[] = [];
  let last = 0;
  for (const m of text.matchAll(MARKER_RE)) {
    items.push({ text: text.slice(last, m.index) });
    const marker = parseMarker(m[1]);
    if (marker) {
      items.push({ marker });
    }
    last = m.index + m[0].length;
  }
  items.push({ text: text.slice(last) });
  return items;
}

async function start(graph: RemoteToolCardGraph, m: Marker, metadata: Meta): Promise<void> {
  const stepKey = graph.getStepKey(metadata);
  const args = (m.args as Record<string, unknown>) ?? {};
  let byId = startArgs.get(graph);
  if (!byId) {
    byId = new Map();
    startArgs.set(graph, byId);
  }
  byId.set(m.id, args);
  await graph.dispatchRunStep(
    stepKey,
    {
      type: StepTypes.TOOL_CALLS,
      tool_calls: [{ id: m.id, name: m.name, args, type: 'tool_call' }],
    },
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

async function end(graph: RemoteToolCardGraph, m: Marker, metadata: Meta): Promise<void> {
  const stepId = graph.toolCallStepIds.get(m.id);
  const runStep = stepId ? graph.getRunStep(stepId) : undefined;
  if (!stepId || !runStep) {
    return;
  }
  const byId = startArgs.get(graph);
  const args = byId?.get(m.id) ?? {};
  byId?.delete(m.id);
  const handler = graph.handlerRegistry?.getHandler(GraphEvents.ON_RUN_STEP_COMPLETED);
  await handler?.handle(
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
        completed_at: Date.now(),
      },
    },
    metadata,
    graph,
  );
  if (m.status === 'error') {
    await graph.closeRunStep(stepId, 'failed', { metadata });
  } else {
    await graph.recordStepCompletion(stepId, { toolCallId: m.id, metadata });
  }
}

/**
 * Turns markers in a message delta into native tool-call cards. Mutates `data` so no marker text
 * survives (the lib reuses the same object for its custom-event path). `emit` aggregates + sends
 * the (cleaned) delta; it runs for text before the first marker, and text after a marker goes
 * straight to the graph's current step (the new message step below the card).
 */
export async function handleRemoteToolCards(
  data: Delta,
  metadata: Meta,
  graph: RemoteToolCardGraph | undefined,
  emit: () => Promise<void>,
): Promise<void> {
  const content = data.delta?.content;
  const held = (graph && heldText.get(graph)) || '';
  const isText = (p: Part) => p.type === 'text' && typeof p.text === 'string';
  const isMarked = (p: Part) => isText(p) && (p.text as string).includes(REMOTE_TOOL_CARD_MARK);
  if (!Array.isArray(content) || (!held && !content.some(isMarked))) {
    return emit();
  }

  const head: Part[] = [];
  let template: Part = { type: 'text' };
  let text = held;
  for (const part of content) {
    if (isText(part)) {
      text += part.text as string;
      template = part;
    } else {
      head.push(part);
    }
  }

  const items = split(text);
  /** Hold back an unfinished marker: it starts at a MARK with no closing MARK yet. */
  const tail = items[items.length - 1] as { text: string };
  const open = tail.text.indexOf(REMOTE_TOOL_CARD_MARK);
  if (graph && open !== -1 && tail.text.length - open <= MAX_HELD) {
    heldText.set(graph, tail.text.slice(open));
    tail.text = tail.text.slice(0, open);
  } else if (graph) {
    heldText.delete(graph);
  }
  /** A stray MARK that is not part of a whole marker is never shown. */
  for (const item of items) {
    if ('text' in item) {
      item.text = item.text.split(REMOTE_TOOL_CARD_MARK).join('');
    }
  }

  const rest: Item[] = [];
  for (const item of items) {
    if (rest.length > 0 || 'marker' in item) {
      rest.push(item);
    } else if (item.text) {
      head.push({ ...template, text: item.text });
    }
  }

  (data.delta as { content: Part[] }).content = head;
  if (head.length > 0) {
    await emit();
  }
  if (!graph) {
    return;
  }
  for (const item of rest) {
    /** A card failure must never throw into the model stream; the marker text is already stripped. */
    try {
      if ('marker' in item) {
        await (item.marker.t === 'start' ? start : end)(graph, item.marker, metadata);
      } else if (item.text) {
        const stepId = graph.getStepIdByKey(graph.getStepKey(metadata));
        await graph.dispatchMessageDelta(
          stepId,
          { content: [{ type: 'text', text: item.text }] },
          metadata,
        );
      }
    } catch (error) {
      logger.error('[handleRemoteToolCards] card operation failed', error);
    }
  }
}
