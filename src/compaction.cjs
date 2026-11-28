'use strict';
// Context compaction. When a conversation grows past the budget, older turns are replaced by a
// model-written summary instead of failing the request. Tool-use / tool-result pairs are never
// split: the cut always lands on a plain user turn, so Kiro never sees an orphaned tool result.
const SOFT_LIMIT_BYTES = 1400 * 1024;   // start compacting above this
const HARD_LIMIT_BYTES = 6 * 1024 * 1024; // never send more than this even after compaction
const KEEP_RECENT_BYTES = 300 * 1024;   // recent tail kept verbatim
const SUMMARY_MARKER = '[Conversation summary]';

const sizeOf = value => Buffer.byteLength(JSON.stringify(value));

// A message the history can safely restart from: a real user turn, not a tool-result carrier.
const isBoundary = message => message?.role === 'user' && !message.toolResults?.length;

function needsCompaction(messages, limit = SOFT_LIMIT_BYTES) { return sizeOf(messages) > limit; }

// Choose where the verbatim tail starts. Returns -1 when no safe cut exists.
function chooseCut(messages, keepRecent = KEEP_RECENT_BYTES) {
  let tail = 0, cut = -1;
  for (let i = messages.length - 1; i > 0; i--) {
    tail += sizeOf(messages[i]);
    if (isBoundary(messages[i])) { cut = i; if (tail >= keepRecent) break; }
  }
  return cut;
}

// Plain-text transcript of the turns being folded into the summary, trimmed per message.
function transcriptOf(messages, perMessage = 4000) {
  const clip = value => { const text = String(value || ''); return text.length > perMessage ? text.slice(0, perMessage) + ' …[truncated]' : text; };
  const lines = [];
  for (const message of messages) {
    if (message.role === 'user' && message.toolResults?.length) {
      for (const result of message.toolResults) lines.push(`TOOL RESULT (${result.status}): ${clip(result.content?.map(item => item.text).join('\n'))}`);
      continue;
    }
    if (message.content) lines.push(`${message.role.toUpperCase()}: ${clip(message.content)}`);
    for (const use of message.toolUses || []) lines.push(`ASSISTANT CALLED ${use.name}: ${clip(JSON.stringify(use.input), 1000)}`);
  }
  return lines.join('\n');
}

const SUMMARY_PROMPT = [
  'Summarise the earlier part of this coding conversation so the work can continue without it.',
  'Keep: the user\'s goals and constraints, decisions made, files created or changed (with paths),',
  'commands run and their outcomes, errors still open, and the current todo state.',
  'Drop pleasantries and repeated tool output. Write concise bullet points. Do not invent anything.',
].join(' ');

// summarise(transcript) -> Promise<string>; supplied by the caller (one extra model call).
async function compact(messages, summarise, options = {}) {
  const cut = chooseCut(messages, options.keepRecent ?? KEEP_RECENT_BYTES);
  if (cut <= 0) return { messages, compacted: false };
  const older = messages.slice(0, cut), recent = messages.slice(cut);
  let summary = '';
  try { summary = String(await summarise(transcriptOf(older)) || '').trim(); } catch (error) { if (options.signal?.aborted) throw error; }
  // Fallback when the summary call fails: keep a mechanical digest rather than losing context.
  if (!summary) summary = transcriptOf(older, 300).slice(-20000);
  const head = { role: 'user', content: `${SUMMARY_MARKER}\n${summary}\n\n(Earlier turns were summarised to fit the context window. Continue from here.)` };
  const ack = { role: 'assistant', content: 'Understood. I will continue from this summary.' };
  return { messages: [head, ack, ...recent], compacted: true, summary, removed: older.length };
}

// Last-resort trim for a single oversized turn (e.g. one huge tool result) after compaction.
function enforceHardLimit(messages, limit = HARD_LIMIT_BYTES) {
  if (sizeOf(messages) <= limit) return messages;
  return messages.map(message => {
    if (!message.toolResults?.length) return message;
    return { ...message, toolResults: message.toolResults.map(result => ({ ...result,
      content: result.content.map(item => ({ ...item, text: String(item.text || '').length > 20000
        ? String(item.text).slice(0, 20000) + '\n[Result truncated to fit the context window.]' : item.text })) })) };
  });
}

module.exports = { needsCompaction, chooseCut, transcriptOf, compact, enforceHardLimit, sizeOf, isBoundary,
  SUMMARY_PROMPT, SUMMARY_MARKER, SOFT_LIMIT_BYTES, HARD_LIMIT_BYTES, KEEP_RECENT_BYTES };
