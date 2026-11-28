'use strict';
// Built-in rule packs, written as Cursor project rules (.cursor/rules/*.mdc) in the open workspace.
// Only files carrying MARKER are treated as ours: they are never overwritten silently and the
// remove action refuses to touch any file the user authored.
const fs = require('node:fs/promises');
const path = require('node:path');

const MARKER = '<!-- kiro-bridge-rule-pack -->';
const FILE_PREFIX = 'kiro-bridge-';

const PACKS = [
  { id: 'engineering', name: '工程方法', description: '先读后改、小步修改、验证后再宣布完成。', alwaysApply: true, globs: '',
    body: [
      '# Engineering method',
      '- Read the relevant files before changing them; match the existing style, libraries and conventions.',
      '- Restate the goal in one sentence, then list the concrete steps before multi-file work.',
      '- Keep each change focused. Do not refactor unrelated code or add features nobody asked for.',
      '- After a change, run the project build, type check or tests that cover it. Fix failures before reporting.',
      '- Report what you verified and what you could not verify. Never claim success without evidence from a tool result.',
      '- When an approach fails twice, stop and diagnose the root cause instead of retrying small variations.',
    ] },
  { id: 'debugging', name: '系统化调试', description: '复现、定位、假设、验证，避免猜测式修改。', alwaysApply: false, globs: '',
    body: [
      '# Systematic debugging',
      'Apply when the user reports a bug, an error message or unexpected behaviour.',
      '1. Reproduce: find the exact input, command or steps that trigger the problem. Capture the full error text.',
      '2. Locate: read the code path from the entry point to the failure. Use logs and stack traces, not guesses.',
      '3. Hypothesise: state the most likely root cause and what evidence would confirm or reject it.',
      '4. Verify: check the hypothesis with a targeted read, log line or test before editing.',
      '5. Fix the root cause, not the symptom. Add a regression test when the project has a test suite.',
      '6. Re-run the original reproduction to confirm the fix.',
    ] },
  { id: 'code-review', name: '代码审查', description: '按正确性、安全、可维护性逐项检查改动。', alwaysApply: false, globs: '',
    body: [
      '# Code review checklist',
      'Apply when asked to review a change, a diff or a pull request.',
      '- Correctness: edge cases, error handling, off-by-one, null/undefined, concurrency and resource cleanup.',
      '- Security: input validation, injection (SQL, shell, path), secrets in code or logs, authorization checks.',
      '- Compatibility: public API changes, migrations, configuration defaults, platform differences.',
      '- Tests: does a test cover the new behaviour and the bug being fixed?',
      '- Readability: naming, dead code, comments that explain why rather than what.',
      'Report findings ordered by severity, each with file, line and a concrete suggestion.',
    ] },
  { id: 'frontend-react', name: '前端 React', description: '组件、状态与性能的常用约定。', alwaysApply: false, globs: '**/*.{tsx,jsx}',
    body: [
      '# React conventions',
      '- Prefer function components and hooks. Keep components small and focused on one responsibility.',
      '- Derive values during render instead of duplicating them in state. Keep state as close to its use as possible.',
      '- Effects are for synchronising with external systems only; do not use them to compute derived data.',
      '- Give list items stable keys from the data, never the array index when items can reorder.',
      '- Memoise (useMemo/useCallback/memo) only where a measured re-render cost justifies it.',
      '- Type props explicitly in TypeScript projects; avoid any.',
    ] },
  { id: 'web-accessibility', name: '网页无障碍', description: '语义化结构、键盘可达与对比度。', alwaysApply: false, globs: '**/*.{html,tsx,jsx,vue,svelte}',
    body: [
      '# Web accessibility baseline',
      '- Use semantic elements (button, nav, main, label) before adding ARIA roles.',
      '- Every interactive control must be reachable and operable with the keyboard, with a visible focus style.',
      '- Images need meaningful alt text; decorative images use alt="".',
      '- Form fields need associated labels and error messages linked with aria-describedby.',
      '- Keep text contrast at WCAG AA (4.5:1 for body text). Do not convey information by colour alone.',
      '- Note: automated checks are not a full audit; manual testing with assistive technology is still required.',
    ] },
];

function render(pack) {
  const front = ['---', `description: ${pack.description}`, `globs: ${pack.globs}`, `alwaysApply: ${pack.alwaysApply}`, '---'];
  return [...front, MARKER, '', ...pack.body, ''].join('\n');
}
const fileOf = (root, id) => path.join(root, '.cursor', 'rules', FILE_PREFIX + id + '.mdc');
const packOf = id => {
  const pack = PACKS.find(item => item.id === id);
  if (!pack) throw new Error('未知的规则包：' + id);
  return pack;
};
function assertRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('请先在 Cursor 中打开一个项目文件夹，规则会写入该项目的 .cursor/rules。');
}

async function readOwned(file) {
  try { const text = await fs.readFile(file, 'utf8'); return { exists: true, owned: text.includes(MARKER), text }; }
  catch (error) { if (error.code === 'ENOENT') return { exists: false, owned: false }; throw error; }
}

async function list(root) {
  const installed = {};
  if (root) for (const pack of PACKS) {
    const state = await readOwned(fileOf(root, pack.id));
    installed[pack.id] = state.exists ? (state.owned ? (state.text === render(pack) ? 'installed' : 'modified') : 'conflict') : 'absent';
  }
  return PACKS.map(pack => ({ id: pack.id, name: pack.name, description: pack.description,
    scope: pack.alwaysApply ? '始终生效' : pack.globs ? '匹配 ' + pack.globs : '按需引用', state: installed[pack.id] || 'absent' }));
}

async function install(root, id) {
  assertRoot(root);
  const pack = packOf(id), file = fileOf(root, id), state = await readOwned(file);
  if (state.exists && !state.owned) throw new Error(`${path.relative(root, file)} 已存在且不是 Kiro Bridge 创建的文件，已停止以免覆盖。`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, render(pack), 'utf8');
  return { id, path: file };
}

async function remove(root, id) {
  assertRoot(root);
  packOf(id);
  const file = fileOf(root, id), state = await readOwned(file);
  if (!state.exists) return { id, removed: false };
  if (!state.owned) throw new Error(`${path.relative(root, file)} 不是 Kiro Bridge 创建的文件，不会删除。`);
  await fs.unlink(file);
  return { id, removed: true };
}

module.exports = { PACKS, MARKER, list, install, remove, render, fileOf };
