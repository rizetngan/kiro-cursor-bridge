'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { compile } = require('../scripts/cursor-schema.cjs');
const { BUILTIN_TOOLS, nativeArgs } = require('../src/agent.cjs');

const shellTool = BUILTIN_TOOLS.find(tool => tool.name === 'run_terminal_command');
const context = { env: { workspacePaths: ['C:/workspace'] } };

test('shell args always include parsingResult', () => {
  const args = nativeArgs(shellTool, { command: 'echo hi' }, 'call-1', context);
  assert.ok(args.parsingResult);
  assert.equal(args.parsingResult.parsingFailed, true);
  assert.deepEqual(args.parsingResult.executableCommands, []);
  assert.equal(args.skipApproval, false);
});

test('parsingResult objects are not shared between calls', () => {
  const a = nativeArgs(shellTool, { command: 'a' }, 'a', context);
  const b = nativeArgs(shellTool, { command: 'b' }, 'b', context);
  assert.notEqual(a.parsingResult, b.parsingResult);
});

const appRoot = process.env.CURSOR_APP_ROOT || 'E:/cursor/resources/app';
const workbench = path.join(appRoot, 'out/vs/workbench/workbench.desktop.main.js');
const schemas = fs.existsSync(workbench) ? compile(fs.readFileSync(workbench, 'utf8')) : undefined;

test('shell args round-trip through the installed Cursor ShellArgs schema', { skip: !schemas && 'Cursor build not found' }, () => {
  const args = nativeArgs(shellTool, { command: 'echo hi' }, 'call-1', context);
  const Type = schemas.type('agent.v1.ShellArgs');
  const decoded = Type.fromBinary(Type.fromJson(args, { ignoreUnknownFields: false }).toBinary()).toJson();
  assert.ok(decoded.parsingResult);
  assert.equal(decoded.parsingResult.parsingFailed, true);
});
