// RP-615: checks sanitizeStream and sanitizeEvents on synthetic input, so the
// evidence writers keep no account inventory. Run: node sanitize-check.mjs
import assert from 'node:assert/strict';
import { redact, sanitizeEvents, sanitizeStream } from './lib.mjs';

const servers = Array.from({ length: 40 }, (_, i) => ({
  name: `secretServer${i}`,
  status: 'connected',
}));
const init = JSON.stringify({
  type: 'system',
  subtype: 'init',
  model: 'm',
  permissionMode: 'auto',
  mcp_servers: servers,
  tools: servers.flatMap((s) => Array.from({ length: 10 }, (_, j) => `mcp__${s.name}__tool${j}`)),
  slash_commands: ['secretCommand'],
  agents: ['secretAgent'],
  skills: ['secretSkill'],
  plugins: [{ name: 'secretPlugin', path: '/x' }],
});
const leaks = (text) => /secret(Server|Command|Agent|Skill|Plugin)/.test(text);
const checkResult = (tail) =>
  JSON.stringify({ seq: 1, kind: 'check-result', data: { outcome: 'fail', tail } });

// a whole init line is reduced to its probe fields and counts
const whole = JSON.parse(sanitizeStream(init));
assert.equal(whole.mcpServerCount, 40);
assert.ok(!leaks(JSON.stringify(whole)), 'whole init line keeps inventory names');
assert.equal(
  sanitizeStream(sanitizeStream(init)),
  sanitizeStream(init),
  'a reduced init line is reduced again',
);

// an rmcp:: line is dropped
assert.equal(sanitizeStream('a\n2026 ERROR rmcp::transport::worker secretServer1\nb'), 'a\nb');

// a whole init line inside a check-result tail is reduced
assert.ok(
  !leaks(sanitizeEvents(checkResult(`x\n${init}`))),
  'init inside a tail keeps inventory names',
);

// check-run keeps only the last 8192 bytes of a sole over-long last line,
// so the tail can be a cut fragment of the init line that no longer parses
assert.ok(init.length > 8192, 'the synthetic init line must be longer than the tail cap');
const fragment = init.slice(-8192);
assert.throws(() => JSON.parse(fragment));
assert.ok(
  !leaks(redact(sanitizeEvents(checkResult(fragment)))),
  'a cut init fragment in a tail keeps inventory names',
);
assert.ok(!leaks(sanitizeStream(fragment)), 'a cut init fragment line keeps inventory names');

// ordinary lines that are not JSON pass unchanged
assert.equal(sanitizeStream('plain text\nError: failed'), 'plain text\nError: failed');
const event = JSON.stringify({ seq: 2, kind: 'controller-usage', data: { trigger: 'Stop' } });
assert.equal(sanitizeEvents(event), event);

console.log('sanitize-check: ok');
