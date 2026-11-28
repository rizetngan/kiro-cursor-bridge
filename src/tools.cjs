'use strict';
// Extended native tools. Each tool maps a Kiro tool call onto a Cursor client-side exec
// (or a Bridge-local operation) and renders a matching Cursor tool-call card.
// Field names follow the installed Cursor agent.v1 schema; see test/tools.test.cjs.
const { randomUUID } = require('node:crypto');
const { ROLE_IDS, applyRole, ROLE_GUIDE } = require('./roles.cjs');

const objectSchema = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });
const str = description => ({ type: 'string', description });
const bool = description => ({ type: 'boolean', description });

// Cursor rejects shell exec args without parsingResult ("Parsing result is required").
// parsingFailed marks the command as unanalysed: Cursor never auto-allowlists it and keeps
// its normal approval prompt.
const unparsedShell = () => ({ parsingFailed: true, executableCommands: [], hasRedirects: false, hasCommandSubstitution: false, redirects: [] });

const TODO_STATUS = { pending: 'TODO_STATUS_PENDING', in_progress: 'TODO_STATUS_IN_PROGRESS', completed: 'TODO_STATUS_COMPLETED', cancelled: 'TODO_STATUS_CANCELLED' };
const TODO_STATUS_NAMES = Object.fromEntries(Object.entries(TODO_STATUS).map(([key, value]) => [value, key]));

// Subagent types the model may request. "general" maps to Cursor's unspecified/general purpose
// type; the others are Cursor built-ins that the renderer resolves to a typed subagent.
const SUBAGENT_TYPES = ['general', 'explore', 'debug', 'shell', 'bash'];
const SUBAGENT_TYPE_IDS = { general: 'generalPurpose', explore: 'explore', debug: 'debug', shell: 'shell', bash: 'bash' };
const SUBAGENT_TYPE_CASES = { general: 'unspecified', explore: 'explore', debug: 'debug', shell: 'shell', bash: 'bash' };

const EXTENDED_TOOLS = [
  { name: 'edit_file', readOnly: false, local: 'edit', display: 'editToolCall',
    description: 'Edit part of an existing text file by exact string replacement. old_string must match the file exactly (including whitespace and indentation) and must be unique unless replace_all is true. Prefer this over write_file for changes to existing files.',
    inputSchema: objectSchema({ path: str('Absolute file path'), old_string: str('Exact text to replace'), new_string: str('Replacement text'),
      replace_all: bool('Replace every occurrence instead of requiring a unique match') }, ['path', 'old_string', 'new_string']) },
  { name: 'update_todos', readOnly: true, local: 'todos', display: 'updateTodosToolCall',
    description: 'Create or update the task checklist shown to the user. Use it for multi-step work: add items up front, set one item in_progress at a time, and mark items completed as soon as they are done. With merge=true, items are matched by id and only the given fields change.',
    inputSchema: objectSchema({
      todos: { type: 'array', description: 'Checklist items', items: objectSchema({
        id: str('Stable item id'), content: str('Item text'),
        status: { type: 'string', enum: Object.keys(TODO_STATUS), description: 'Item status' } }, ['id']) },
      merge: bool('Merge into the existing list (true) or replace it (false)'),
    }, ['todos', 'merge']) },
  { name: 'web_search', readOnly: true, local: 'search', display: 'webSearchToolCall',
    description: 'Search the web and return ranked results with title, URL and snippet. Use for recent information, documentation or anything outside the workspace. Follow up with fetch_url to read a specific result.',
    inputSchema: objectSchema({ query: str('Search query'), limit: { type: 'integer', minimum: 1, maximum: 10, description: 'Maximum results (default 5)' } }, ['query']) },
  { name: 'read_lints', readOnly: true, native: 'diagnosticsArgs', display: 'readLintsToolCall',
    description: 'Read the current compiler and linter diagnostics Cursor has for one or more files. Use after editing to check for errors you introduced.',
    inputSchema: objectSchema({ paths: { type: 'array', items: str('Absolute file path'), description: 'Files to check (max 10)' } }, ['paths']) },
  // Runs in the bridge: Cursor's renderer exec router has no fetch handler on the legacy agent path.
  { name: 'fetch_url', readOnly: true, local: 'fetch', display: 'fetchToolCall',
    description: 'Fetch a public web page or text resource over HTTP(S) and return its readable text (HTML is converted to text). Use for documentation, articles or URLs the user points to. Local and private network addresses are blocked.',
    inputSchema: objectSchema({ url: str('http:// or https:// URL') }, ['url']) },
  { name: 'run_background_command', readOnly: false, native: 'backgroundShellSpawnArgs', display: 'shellToolCall',
    description: 'Start a long-running command (dev server, watcher) in the background through Cursor with its normal approval flow. Returns a shell id; output is written to the terminals folder as <shell id>.txt, which you can read with read_file.',
    inputSchema: objectSchema({ command: str('Shell command'), working_directory: str('Absolute working directory') }, ['command']) },
  { name: 'write_shell_stdin', readOnly: false, native: 'writeShellStdinArgs', display: 'writeShellStdinToolCall',
    description: 'Write characters to the stdin of a background command started with run_background_command. Include "\\n" to submit a line.',
    inputSchema: objectSchema({ shell_id: { type: 'integer', minimum: 0, description: 'Shell id returned by run_background_command' }, chars: str('Characters to write') }, ['shell_id', 'chars']) },
  { name: 'task', readOnly: false, native: 'subagentArgs', display: 'taskToolCall',
    description: 'Delegate a self-contained task to a subagent that works in its own context with the same tools, then returns a final report. Use for broad codebase exploration, independent investigations, or parallelisable work. Give it a complete, standalone prompt: it cannot see this conversation. Types: general (any task), explore (read-only codebase research), debug (root-cause investigation), shell/bash (command-line work). ' + ROLE_GUIDE + ' Treat role reports as evidence to verify; you remain responsible for the final answer.',
    inputSchema: objectSchema({
      description: str('Short (3-6 word) title for the task'),
      prompt: str('Complete standalone instructions for the subagent, including what to return'),
      subagent_type: { type: 'string', enum: SUBAGENT_TYPES, description: 'Subagent type (default general)' },
      readonly: bool('Restrict the subagent to read-only tools'),
      role: { type: 'string', enum: ROLE_IDS, description: 'Optional role preset; overrides subagent_type' },
    }, ['description', 'prompt']) },
];

const isText = value => typeof value === 'string';
function requireString(input, field) {
  if (!isText(input[field])) throw new Error('工具参数 ' + field + ' 必须是字符串。');
  return input[field];
}

// ---------- edit_file (Bridge-local: read -> replace -> write through Cursor) ----------
function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0, at = text.indexOf(needle);
  while (at !== -1) { count++; at = text.indexOf(needle, at + needle.length); }
  return count;
}
function applyEdit(content, input) {
  const oldString = requireString(input, 'old_string'), newString = requireString(input, 'new_string');
  if (!oldString) throw new Error('old_string 不能为空。要创建新文件请使用 write_file。');
  if (oldString === newString) throw new Error('old_string 与 new_string 相同，没有需要修改的内容。');
  // Normalise line endings for matching, then restore the file's own style.
  const crlf = content.includes('\r\n');
  const base = crlf ? content.replace(/\r\n/g, '\n') : content;
  const find = oldString.replace(/\r\n/g, '\n'), replace = newString.replace(/\r\n/g, '\n');
  const count = countOccurrences(base, find);
  if (count === 0) throw new Error('old_string 在文件中不存在。请先用 read_file 读取最新内容，并确保缩进与空白完全一致。');
  if (count > 1 && input.replace_all !== true) throw new Error(`old_string 在文件中出现了 ${count} 次。请提供更多上下文使其唯一，或设置 replace_all 为 true。`);
  const next = input.replace_all === true ? base.split(find).join(replace) : base.replace(find, () => replace);
  const lines = value => (value ? value.split('\n').length : 0);
  return { content: crlf ? next.replace(/\n/g, '\r\n') : next, replacements: input.replace_all === true ? count : 1,
    linesAdded: lines(replace) * (input.replace_all === true ? count : 1), linesRemoved: lines(find) * (input.replace_all === true ? count : 1) };
}

// ---------- update_todos (Bridge-local state) ----------
class TodoList {
  constructor(items = []) { this.items = items.map(item => ({ ...item })); }
  update(input) {
    if (!Array.isArray(input.todos)) throw new Error('todos 必须是数组。');
    const now = Date.now(), merge = input.merge === true;
    const byId = new Map((merge ? this.items : []).map(item => [item.id, item]));
    for (const raw of input.todos) {
      if (!raw || !isText(raw.id) || !raw.id.trim()) throw new Error('每个待办项都需要 id。');
      if (raw.status !== undefined && !Object.hasOwn(TODO_STATUS, raw.status)) throw new Error('待办状态无效：' + raw.status);
      const previous = byId.get(raw.id);
      if (!previous && !isText(raw.content)) throw new Error('新待办项需要 content：' + raw.id);
      byId.set(raw.id, {
        id: raw.id, content: isText(raw.content) ? raw.content : previous.content,
        status: raw.status || previous?.status || 'pending',
        createdAt: previous?.createdAt || now, updatedAt: now,
      });
    }
    // Keep the original order for merged items; append new ones in the order given.
    const order = merge ? [...this.items.map(item => item.id), ...input.todos.map(item => item.id)] : input.todos.map(item => item.id);
    this.items = [...new Set(order)].map(id => byId.get(id)).filter(Boolean);
    return this.items;
  }
  toCursor() {
    return this.items.map(item => ({ id: item.id, content: item.content, status: TODO_STATUS[item.status],
      createdAt: String(item.createdAt), updatedAt: String(item.updatedAt), dependencies: [] }));
  }
  summary() {
    if (!this.items.length) return 'The checklist is empty.';
    return this.items.map(item => `- [${item.status}] ${item.id}: ${item.content}`).join('\n');
  }
}

// ---------- native exec argument builders ----------
function workspaceRoot(context) { return context?.env?.workspacePaths?.[0] || ''; }

function nativeArgsFor(tool, input, callId, context, session) {
  switch (tool.name) {
    case 'fetch_url': {
      const url = requireString(input, 'url').trim();
      if (!/^https?:\/\//i.test(url)) throw new Error('fetch_url 只支持 http:// 或 https:// 地址。');
      return { url, toolCallId: callId };
    }
    case 'run_background_command': {
      const command = requireString(input, 'command');
      return { command, workingDirectory: String(input.working_directory || workspaceRoot(context)), toolCallId: callId,
        parsingResult: unparsedShell(), enableWriteShellStdinTool: true, description: 'Kiro Bridge · ' + command.slice(0, 100),
        skipApproval: false, suppressStdinLogging: false, smartModeClassifierAllowed: false, adminCommandDenylist: [] };
    }
    case 'write_shell_stdin': {
      const shellId = Number(input.shell_id);
      if (!Number.isInteger(shellId) || shellId < 0) throw new Error('shell_id 必须是非负整数。');
      return { shellId, chars: requireString(input, 'chars') };
    }
    case 'task': {
      input = applyRole(input);
      const type = input.subagent_type === undefined ? 'general' : input.subagent_type;
      if (!SUBAGENT_TYPES.includes(type)) throw new Error('subagent_type 无效：' + type);
      const prompt = requireString(input, 'prompt');
      if (!prompt.trim()) throw new Error('prompt 不能为空。');
      const child = childModelFor(session, type);
      return { toolCallId: callId, subagentType: SUBAGENT_TYPE_IDS[type], modelId: child.modelId, prompt,
        readonly: input.readonly === true || type === 'explore', parentConversationId: session.conversationId,
        rootParentConversationId: session.rootConversationId || session.conversationId,
        modelParameters: child.parameters, mode: 'TASK_MODE_AGENT', environment: 'SUBAGENT_EXECUTION_ENVIRONMENT_LOCAL' };
    }
    default: throw new Error('不支持的工具。');
  }
}

// Resolve the subagent model from Cursor's native "Task Models" setting. Cursor 3.28 only offers
// it for "explore"; any other type, "Default" and "Inherit from parent" keep the parent Kiro model.
function childModelFor(session, type) {
  const inherit = { modelId: session.childModelId, parameters: session.childModelParameters || [] };
  const names = new Set([type, SUBAGENT_TYPE_IDS[type]]);
  const override = (session.subagentModelOverrides || []).find(item => names.has(item?.subagentType));
  if (!override || override.inherit) return inherit;
  if (override.disabled) throw new Error(`Cursor 设置中已禁用 ${type} 子代理（Task Models 设为 Disable），请改用其他类型或直接完成任务。`);
  const modelId = override.model?.modelId;
  if (typeof modelId !== 'string' || !modelId || modelId === 'default') return inherit;
  const parameters = (Array.isArray(override.model.parameters) ? override.model.parameters : [])
    .filter(item => item && typeof item.id === 'string').map(item => ({ id: item.id, value: String(item.value) }));
  return { modelId, parameters };
}

// ---------- Cursor tool-call cards ----------
function taskArgsCard(input) {
  input = applyRole(input);
  const type = input.subagent_type && SUBAGENT_TYPES.includes(input.subagent_type) ? input.subagent_type : 'general';
  return { description: String(input.description || 'Subagent task'), prompt: String(input.prompt || ''),
    subagentType: { [SUBAGENT_TYPE_CASES[type]]: {} }, attachments: [], respondingToMessageIds: [],
    mode: 'TASK_MODE_AGENT', environment: 'SUBAGENT_EXECUTION_ENVIRONMENT_LOCAL' };
}
function cardFor(tool, input, args, result, extra = {}) {
  const callId = extra.callId;
  switch (tool.name) {
    case 'edit_file': {
      const card = { args: { path: String(input.path), ...(extra.after !== undefined ? { streamContent: extra.after } : {}) } };
      if (extra.error) card.result = { error: { path: String(input.path), error: extra.error, modelVisibleError: extra.error } };
      else if (extra.after !== undefined && extra.done) card.result = { success: { path: String(input.path), afterFullFileContent: extra.after,
        ...(extra.before !== undefined ? { beforeFullFileContent: extra.before } : {}),
        ...(extra.linesAdded !== undefined ? { linesAdded: extra.linesAdded, linesRemoved: extra.linesRemoved } : {}) } };
      return { editToolCall: card, toolCallId: callId };
    }
    case 'update_todos': {
      const todos = extra.todos || [];
      return { updateTodosToolCall: { args: { todos, merge: input.merge === true },
        ...(extra.done ? { result: extra.error ? { error: { error: extra.error } } : { success: { todos, totalCount: todos.length, wasMerge: input.merge === true } } } : {}) },
      toolCallId: callId };
    }
    case 'web_search': {
      // Native Cursor web search card: args.searchTerm, result.success.references[{title,url,chunk}].
      const card = { args: { searchTerm: String(input.query || ''), toolCallId: callId } };
      if (extra.done) card.result = extra.error ? { error: { error: extra.error } }
        : { success: { references: (extra.references || []).map(item => ({ title: item.title, url: item.url, chunk: item.snippet })) } };
      return { webSearchToolCall: card, toolCallId: callId };
    }
    case 'read_lints': {
      const card = { args: { paths: (input.paths || []).map(String) } };
      if (extra.done) card.result = extra.error ? { error: { errorMessage: extra.error } } : { success: extra.lints };
      return { readLintsToolCall: card, toolCallId: callId };
    }
    case 'fetch_url': {
      const card = { args: { url: args?.url || String(input.url || ''), toolCallId: callId } };
      if (result) card.result = result.success ? { success: { url: card.args.url, content: String(result.success.content || '').slice(0, 20000),
        statusCode: Number(result.success.statusCode) || 0, contentType: String(result.success.contentType || '') } }
        : { error: { url: card.args.url, error: errorText(result) } };
      return { fetchToolCall: card, toolCallId: callId };
    }
    case 'run_background_command': {
      const card = { args: { command: args.command, workingDirectory: args.workingDirectory, toolCallId: args.toolCallId,
        parsingResult: args.parsingResult, isBackground: true, timeout: 0, skipApproval: false, description: args.description }, description: args.description };
      if (result) card.result = result.success
        ? { success: { command: args.command, workingDirectory: args.workingDirectory, exitCode: 0, signal: '', stdout: '', stderr: '', executionTime: 0,
          shellId: Number(result.success.shellId) || 0, ...(result.success.pid ? { pid: Number(result.success.pid) } : {}) }, isBackground: true }
        : { spawnError: { command: args.command, workingDirectory: args.workingDirectory, error: errorText(result) } };
      return { shellToolCall: card, toolCallId: callId };
    }
    case 'write_shell_stdin': {
      const card = { args };
      if (result) card.result = result.success ? { success: { shellId: Number(result.success.shellId) || args.shellId,
        terminalFileLengthBeforeInputWritten: Number(result.success.terminalFileLengthBeforeInputWritten) || 0 } }
        : { error: { error: errorText(result) } };
      return { writeShellStdinToolCall: card, toolCallId: callId };
    }
    case 'task': {
      const card = { args: taskArgsCard(input) };
      if (result) card.result = result.success
        ? { success: { conversationSteps: [], agentId: String(result.success.agentId || ''), isBackground: false,
          ...(result.success.finalMessage ? { resultSuffix: '' } : {}),
          ...(result.success.transcriptPath ? { transcriptPath: String(result.success.transcriptPath) } : {}) } }
        : { error: { error: errorText(result) } };
      return { taskToolCall: card, toolCallId: callId };
    }
    default: throw new Error('不支持的工具。');
  }
}

function errorText(result) {
  const value = result?.error?.error || result?.error?.message || result?.error?.errorMessage
    || Object.values(result || {}).find(item => item && typeof item === 'object' && (item.error || item.reason))?.error
    || Object.values(result || {}).find(item => item && typeof item === 'object' && item.reason)?.reason;
  return String(value || JSON.stringify(result || {})).slice(0, 2000);
}

// Model-facing text for results of the extended tools.
function modelText(tool, result, extra = {}) {
  switch (tool.name) {
    case 'task': {
      if (!result?.success) return 'Subagent failed: ' + errorText(result);
      const s = result.success;
      return [`Subagent finished (agent id ${s.agentId || 'unknown'}, ${Number(s.toolCallCount) || 0} tool calls).`,
        s.transcriptPath ? 'Transcript: ' + s.transcriptPath : '', '', 'Final report:', s.finalMessage || '(no final message)'].filter(line => line !== '').join('\n');
    }
    case 'run_background_command': {
      if (!result?.success) return 'Background command failed: ' + errorText(result);
      const folder = extra.terminalsFolder;
      return `Background command started. Shell id: ${result.success.shellId}.` + (result.success.pid ? ` PID: ${result.success.pid}.` : '')
        + (folder ? `\nOutput is written to ${folder}/${result.success.shellId}.txt; read it with read_file to check progress.` : '\nOutput is written to <terminals folder>/<shell id>.txt.');
    }
    case 'fetch_url': {
      if (!result?.success) return 'Fetch failed: ' + errorText(result);
      const s = result.success, content = String(s.content || '');
      return `HTTP ${s.statusCode} ${s.contentType || ''}\n` + (content.length > 100000 ? content.slice(0, 100000) + '\n[Content truncated.]' : content);
    }
    default: return JSON.stringify(result);
  }
}

// Map a DiagnosticsSuccess (single file) into the ReadLints card shape.
function lintsFrom(results) {
  const fileDiagnostics = [];
  let total = 0;
  for (const { path, result } of results) {
    const diagnostics = (result?.success?.diagnostics || []).map(item => ({
      severity: item.severity || 'DIAGNOSTIC_SEVERITY_UNSPECIFIED',
      range: { start: { line: Number(item.range?.start?.line) || 0, column: Number(item.range?.start?.column) || 0 },
        end: { line: Number(item.range?.end?.line) || 0, column: Number(item.range?.end?.column) || 0 } },
      message: String(item.message || ''), source: String(item.source || ''), code: String(item.code || ''), isStale: Boolean(item.isStale),
    }));
    total += diagnostics.length;
    fileDiagnostics.push({ path, diagnostics, diagnosticsCount: diagnostics.length });
  }
  return { fileDiagnostics, totalFiles: fileDiagnostics.length, totalDiagnostics: total };
}
function lintsText(results) {
  const lines = [];
  for (const { path, result } of results) {
    if (!result?.success) { lines.push(`${path}: ${errorText(result)}`); continue; }
    const items = result.success.diagnostics || [];
    if (!items.length) { lines.push(`${path}: no diagnostics.`); continue; }
    lines.push(`${path}: ${items.length} diagnostic(s)`);
    for (const item of items.slice(0, 200)) {
      const severity = String(item.severity || '').replace('DIAGNOSTIC_SEVERITY_', '').toLowerCase() || 'info';
      const line = (Number(item.range?.start?.line) || 0) + 1, column = (Number(item.range?.start?.column) || 0) + 1;
      lines.push(`  ${line}:${column} ${severity}${item.source ? ' [' + item.source + ']' : ''}${item.code ? ' ' + item.code : ''}: ${item.message}`);
    }
  }
  return lines.join('\n');
}

module.exports = {
  EXTENDED_TOOLS, TODO_STATUS, TODO_STATUS_NAMES, SUBAGENT_TYPES, SUBAGENT_TYPE_IDS, childModelFor,
  applyEdit, countOccurrences, TodoList, nativeArgsFor, cardFor, modelText, errorText, lintsFrom, lintsText,
  unparsedShell, taskArgsCard, newId: () => randomUUID(),
};
