import 'dotenv/config';

const KEY = process.env.ANTHROPIC_API_KEY;
const configuredModel = process.env.ANTHROPIC_MODEL?.trim();
const retiredSonnet = new Set(['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929']);
const MODEL = configuredModel && !retiredSonnet.has(configuredModel)
  ? configuredModel
  : 'claude-sonnet-4-6';

export const hasAnthropic = Boolean(KEY);

/** Single-shot call. Returns plain text, or null if unavailable. */
export async function complete(prompt, { maxTokens = 1500, system, timeoutMs = 0, onFailure, outputSchema, onResponse } = {}) {
  if (!KEY) { onFailure?.('not_configured'); return null; }
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      ...(timeoutMs > 0 ? {signal: AbortSignal.timeout(timeoutMs)} : {}),
      headers: {
        'content-type': 'application/json',
        'x-api-key': KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        ...(outputSchema ? {output_config:{format:{type:'json_schema',schema:outputSchema}}} : {}),
        system,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    if (!res.ok) { onFailure?.(`http_${res.status}`); return null; }
    const json = await res.json();
    onResponse?.({model:json.model||MODEL,stop_reason:json.stop_reason,usage:json.usage||null});
    if(outputSchema && json.stop_reason!=='end_turn') { onFailure?.(json.stop_reason||'incomplete_response'); return null; }
    return (json.content || [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();
  } catch (error) {
    onFailure?.(/timeout|abort/i.test(error.name||'')?'timeout':'request_failed');
    return null;
  }
}

/** Parse a JSON array out of a model response that may be fenced. */
export function parseJsonArray(text) {
  if (!text) return null;
  const cleaned = text.replace(/```json/gi, '').replace(/```/g, '').trim();
  const start = cleaned.indexOf('[');
  const end = cleaned.lastIndexOf(']');
  if (start === -1 || end === -1) return null;
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
