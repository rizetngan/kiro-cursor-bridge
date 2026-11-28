'use strict';
// Kiro's prompt-level thinking protocol (<thinking_mode>enabled</thinking_mode>) makes the
// model emit its reasoning inline as <thinking>...</thinking> before the answer. This splitter
// separates that reasoning from the visible answer while text is still streaming, so Cursor
// can render it as a thinking block. Tags may arrive split across stream chunks.
const OPEN = '<thinking>', CLOSE = '</thinking>';

class ThinkingSplitter {
  constructor({ enabled = true } = {}) {
    this.enabled = enabled;
    // Only a leading <thinking> block counts; once answer text appears, tags are literal text.
    this.state = enabled ? 'start' : 'text';
    this.buffer = '';
  }
  // Returns [{ type: 'thinking' | 'text', text }] for the chunk; may hold back a partial tag.
  push(chunk) {
    if (this.state === 'text') return chunk ? [{ type: 'text', text: chunk }] : [];
    this.buffer += chunk;
    const out = [];
    for (;;) {
      if (this.state === 'start') {
        const trimmed = this.buffer.replace(/^\s+/, '');
        if (!trimmed) return out; // only whitespace so far
        if (trimmed.startsWith(OPEN)) { this.buffer = trimmed.slice(OPEN.length); this.state = 'thinking'; continue; }
        if (OPEN.startsWith(trimmed)) return out; // could still become <thinking>
        this.state = 'text';
        const text = this.buffer; this.buffer = '';
        if (text) out.push({ type: 'text', text });
        return out;
      }
      if (this.state === 'thinking') {
        const end = this.buffer.indexOf(CLOSE);
        if (end >= 0) {
          if (end > 0) out.push({ type: 'thinking', text: this.buffer.slice(0, end) });
          this.buffer = this.buffer.slice(end + CLOSE.length).replace(/^\s+/, '');
          this.state = 'text';
          if (this.buffer) out.push({ type: 'text', text: this.buffer });
          this.buffer = '';
          return out;
        }
        // Emit everything except a possible partial closing tag at the end.
        let keep = 0;
        for (let n = Math.min(CLOSE.length - 1, this.buffer.length); n > 0; n--) {
          if (CLOSE.startsWith(this.buffer.slice(-n))) { keep = n; break; }
        }
        const emit = this.buffer.slice(0, this.buffer.length - keep);
        if (emit) out.push({ type: 'thinking', text: emit });
        this.buffer = this.buffer.slice(this.buffer.length - keep);
        return out;
      }
      return out;
    }
  }
  // Flush at end of stream. An unclosed thinking block is still reasoning, not answer text.
  end() {
    const rest = this.buffer; this.buffer = '';
    if (!rest) return [];
    if (this.state === 'thinking') return [{ type: 'thinking', text: rest }];
    return [{ type: 'text', text: rest }];
  }
}

module.exports = { ThinkingSplitter, OPEN, CLOSE };
