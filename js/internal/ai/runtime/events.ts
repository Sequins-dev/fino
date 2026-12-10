/**
 * internal:ai/runtime/events — agent event folding and text-delta streaming.
 *
 * Folds ordered {@link AgentEvent} values into the coarse retained
 * {@link AgentRunView} signal and exposes {@link streamText} to filter text
 * deltas out of an {@link AgentStream}.
 *
 * @internal
 */
import type { ModelStreamState } from 'fino:ai/model';
import { foldModelStreamEvent, type ModelStreamBuffers } from 'internal:ai/shared';
import type { AgentEvent, AgentRunView, AgentStream } from './types.ts';

/**
 * Iterate over only text deltas from an agent stream.
 *
 * Filters the event stream down to `text_delta` payloads, discarding tool
 * activity, lifecycle events, and the final result. Await `stream.result`
 * separately when the run outcome matters.
 */
export async function* streamText(stream: AgentStream): AsyncGenerator<string> {
  for await (const ev of stream.reader) {
    if (ev.type === 'model_event' && ev.event.type === 'text_delta') yield ev.event.text;
  }
}

/** Create the initial retained view for an agent stream. */
export function initialAgentRunView(): AgentRunView {
  return {
    status: 'streaming',
    text: '',
    currentTool: null,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
    },
    stepIndex: 0,
  };
}

/** Incrementally fold one `AgentEvent` into a retained `AgentRunView`. */
export function foldAgentEvent(
  state: AgentRunView,
  modelState: ModelStreamState,
  event: AgentEvent,
  buffers: ModelStreamBuffers,
): AgentRunView {
  switch (event.type) {
    case 'model_event': {
      const nextModel = foldModelStreamEvent(modelState, event.event, buffers);
      modelState.text = nextModel.text;
      modelState.reasoning = nextModel.reasoning;
      modelState.usage = nextModel.usage;
      modelState.stopReason = nextModel.stopReason;
      return {
        ...state,
        status: event.event.type === 'error' ? 'error' : state.status,
        text: nextModel.text,
        usage: nextModel.usage,
      };
    }
    case 'step_start':
      return {
        ...state,
        status: 'streaming',
        currentTool: null,
        stepIndex: event.stepIndex,
      };
    case 'step_end':
      return {
        ...state,
        status: 'streaming',
        stepIndex: event.stepIndex + 1,
      };
    case 'tool_start':
      return {
        ...state,
        status: 'tool',
        currentTool: {
          id: event.id,
          name: event.name,
        },
        stepIndex: event.stepIndex,
      };
    case 'tool_result':
    case 'tool_error':
      return {
        ...state,
        status: event.type === 'tool_error' ? 'error' : 'streaming',
        currentTool: null,
        stepIndex: event.stepIndex,
      };
    case 'suspend':
      return {
        ...state,
        status: 'suspended',
        currentTool: null,
        stepIndex: event.stepIndex,
      };
    case 'final':
      return {
        ...state,
        status: 'done',
        currentTool: null,
        text: event.result.text,
        usage: event.result.usage,
        ...(event.result.cost !== undefined ? { cost: event.result.cost } : {}),
        stepIndex: event.result.steps.length,
      };
    default:
      return state;
  }
}
