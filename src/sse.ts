function chunkBase(data: any): { id: string; object: string; created: number; model: string } {
  return {
    id: typeof data?.id === 'string' ? data.id : `chatcmpl-${Date.now()}`,
    object: 'chat.completion.chunk',
    created: typeof data?.created === 'number' ? data.created : Math.floor(Date.now() / 1000),
    model: typeof data?.model === 'string' ? data.model : 'unknown',
  };
}

function line(payload: unknown): Buffer {
  return Buffer.from(`data: ${JSON.stringify(payload)}\n\n`, 'utf8');
}

export function buildSseEvents(data: any, includeUsage = true): Buffer[] {
  const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
  const message = choice?.message ?? {};
  const base = chunkBase(data);
  const events: Buffer[] = [];

  events.push(
    line({
      ...base,
      choices: [
        {
          index: 0,
          delta: { role: message.role || 'assistant' },
          finish_reason: null,
        },
      ],
    }),
  );

  if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
    events.push(
      line({
        ...base,
        choices: [
          {
            index: 0,
            delta: { reasoning_content: message.reasoning_content },
            finish_reason: null,
          },
        ],
      }),
    );
  }

  if (typeof message.content === 'string' && message.content.length > 0) {
    events.push(
      line({
        ...base,
        choices: [
          {
            index: 0,
            delta: { content: message.content },
            finish_reason: null,
          },
        ],
      }),
    );
  }

  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    const toolCalls = message.tool_calls.map((toolCall: any, index: number) => {
      const rawArguments = toolCall?.function?.arguments;
      const args =
        typeof rawArguments === 'string'
          ? rawArguments
          : rawArguments === undefined
            ? ''
            : JSON.stringify(rawArguments);
      return {
        index,
        id: toolCall?.id || `call_${index}`,
        type: toolCall?.type || 'function',
        function: {
          name: toolCall?.function?.name || toolCall?.name || '',
          arguments: args,
        },
      };
    });
    events.push(
      line({
        ...base,
        choices: [
          {
            index: 0,
            delta: { tool_calls: toolCalls },
            finish_reason: null,
          },
        ],
      }),
    );
  }

  events.push(
    line({
      ...base,
      choices: [
        {
          index: 0,
          delta: {},
          finish_reason: choice?.finish_reason || 'stop',
        },
      ],
    }),
  );

  if (includeUsage && data?.usage) {
    events.push(
      line({
        ...base,
        choices: [],
        usage: data.usage,
      }),
    );
  }

  events.push(Buffer.from('data: [DONE]\n\n', 'utf8'));
  return events;
}

/** The first event of a stream: announces the role and carries no content. */
export function openingChunk(model: unknown): Buffer {
  return line({
    ...chunkBase({ model: typeof model === 'string' ? model : undefined }),
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  });
}

export function errorEvent(message: string, code = 'gateway_error'): Buffer {
  return line({ error: { message, type: code } });
}
