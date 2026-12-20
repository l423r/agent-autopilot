// A result or turn total can include many tool calls. Only the last model
// request in this process measures the current context.
const count = n => Number.isSafeInteger(n) && n >= 0;
const size = n => count(n) && n > 0;
export const estimateTokens = text => Math.ceil(Buffer.byteLength(text) / 3);

export function runUsage() {
  const snapshot = {};
  let assistantUsage = false;
  return {
    snapshot,
    observe(event) {
      const msg = event.type === 'event_msg' ? event.payload ?? event.msg : event;
      if (msg?.type === 'token_count' && msg.info) {
        const { model_context_window, last_token_usage } = msg.info;
        if (size(model_context_window)) snapshot.windowTokens = model_context_window;
        if (last_token_usage) {
          snapshot.usedTokens = last_token_usage.total_tokens;
          assistantUsage = false;
        }
      } else if (msg?.type === 'assistant') {
        const { model, usage } = msg.message ?? {};
        if (model) snapshot.model = model;
        // An earlier tool call is not a measurement of the final response.
        // Explicit token_count telemetry is independent of assistant frames.
        if (assistantUsage) delete snapshot.usedTokens;
        assistantUsage = Boolean(usage);
        if (!usage) return;
        const parts = [usage?.input_tokens, usage?.cache_read_input_tokens ?? 0,
          usage?.cache_creation_input_tokens ?? 0, usage?.output_tokens ?? 0];
        snapshot.usedTokens = parts.every(count) ? parts.reduce((a, b) => a + b) : null;
      } else if (msg?.type === 'result' && msg.modelUsage) {
        const models = Object.keys(msg.modelUsage);
        const model = snapshot.model ?? (models.length === 1 ? models[0] : null);
        const window = msg.modelUsage[model]?.contextWindow;
        if (size(window)) snapshot.windowTokens = window;
        if (model) snapshot.model = model;
      }
    },
  };
}

export function contextMeter(cfg, snapshot, summary, fallback) {
  const options = cfg.chatContext ?? {};
  const windowTokens = [snapshot?.windowTokens, options.windowTokens].find(size) ?? null;
  const measured = count(snapshot?.usedTokens);
  const usedTokens = measured ? snapshot.usedTokens : snapshot?.estimate ?? (windowTokens ? fallback() : null);
  const reserveTokens = count(options.reserveTokens) ? options.reserveTokens
    : windowTokens && Math.ceil(windowTokens / 10);
  const capacity = windowTokens && windowTokens - reserveTokens;
  const known = capacity > 0;
  const thresholdPercent = options.thresholdPercent > 0 && options.thresholdPercent <= 100
    ? options.thresholdPercent : 80;
  return {
    model: snapshot?.model ?? cfg.chatModel ?? null,
    source: !known ? 'unknown' : measured ? 'telemetry' : 'estimate',
    windowTokens, reserveTokens, usedTokens,
    availableTokens: known ? Math.max(0, capacity - usedTokens) : null,
    percent: known ? Math.min(100, usedTokens * 100 / capacity) : null,
    thresholdPercent, lastCompactionAt: summary?.at ?? null,
  };
}
