'use strict';
// Subagent role presets for the task tool. A role picks the Cursor subagent type, forces
// read-only where the role only gathers evidence, and prefixes the prompt with a brief.
// The parent agent stays responsible for the final answer; role reports are evidence to verify.
const ROLES = {
  scout: { label: '现状侦察', type: 'explore', readonly: true,
    brief: 'Role: scout. Map the relevant code before any change. Report entry points, data flow, key files with paths and line numbers, and open questions. Do not modify anything.' },
  design: { label: '方案设计', type: 'explore', readonly: true,
    brief: 'Role: designer. Propose an implementation approach for the task. Compare at most two options with trade-offs, list the files each would touch, and recommend one. Do not modify anything.' },
  debug: { label: 'Bug 追因', type: 'debug', readonly: true,
    brief: 'Role: debugger. Find the root cause. Reproduce if possible, trace the failing path, state the cause with evidence (file, line, log or output). Do not fix it; report the cause and a suggested fix.' },
  review: { label: '技术复审', type: 'general', readonly: true,
    brief: 'Role: reviewer. Review the described change for correctness, security, compatibility and missing tests. Report findings ordered by severity with file and line. Do not modify anything.' },
  verify: { label: '完成度验真', type: 'general', readonly: false,
    brief: 'Role: verifier. Check that the described work is actually complete: run the build, tests or commands that prove it, and compare the result with each stated requirement. Do not edit source files; report pass/fail per requirement with the evidence.' },
};
const ROLE_IDS = Object.keys(ROLES);

function roleBrief(id) {
  const role = ROLES[id];
  if (!role) throw new Error('role 无效：' + id + '。可选：' + ROLE_IDS.join(', '));
  return role;
}
// Merge a role into task input: the role decides type and read-only unless the caller asked for stricter.
function applyRole(input) {
  if (input.role === undefined || input.role === '') return input;
  const role = roleBrief(String(input.role));
  return { ...input, subagent_type: role.type, readonly: role.readonly || input.readonly === true,
    prompt: role.brief + '\n\n' + String(input.prompt || ''), description: String(input.description || role.label) };
}
const ROLE_GUIDE = 'Roles (optional, sets type and read-only for you): ' +
  ROLE_IDS.map(id => `${id} = ${ROLES[id].brief.split('.')[1].trim().toLowerCase()}`).join('; ') + '.';

module.exports = { ROLES, ROLE_IDS, applyRole, roleBrief, ROLE_GUIDE };
