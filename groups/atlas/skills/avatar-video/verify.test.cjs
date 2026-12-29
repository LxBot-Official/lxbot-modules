// Offline: exercise the documented arguments with the upstream parsers only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const doc = fs.readFileSync(path.join(__dirname, 'SKILL.md'), 'utf8');
const cliPath = '/agent/current/global/skills/minimax-video/scripts/minimax_video.cjs';
const repoCli = path.resolve(__dirname, '../../../../skills/minimax-video/scripts/minimax_video.cjs');
const cli = require(fs.existsSync(repoCli) ? repoCli : cliPath);
const commands = [...doc.matchAll(/^```bash\nnode "\$CLI" (.+)\n```$/gm)].map(m => m[1].split(' '));
const values = {
  '"$FRAME"': '/workspace/synthetic frame.png',
  '"$PROMPT"': '左侧递出花束，右侧接住。',
  '"$TASK"': '12345',
  '"$OUT"': '/workspace/out/synthetic.mp4',
};
function args(name) {
  const matches = commands.filter(c => c[0] === name);
  assert.equal(matches.length, 1, name);
  return matches[0].slice(1).map(token => values[token] ?? token);
}

test('discovery and workflow checkpoints', () => {
  assert.match(doc, /^---\nname: avatar-video\ndescription: [^\n]{1,1024}\n---\n/u);
  assert.ok(doc.includes(cliPath));
  let pos = -1;
  for (const term of ['overlay.md', 'get_user_profile', 'read', 'avatarRef', 'secret_grants', 'generate_image', '复查', '"$CLI" create', 'task_id', '禁止盲目重提', 'ffprobe', 'ffmpeg', 'send_message']) {
    pos = doc.indexOf(term, pos + 1);
    assert.notEqual(pos, -1, term);
  }
});

test('single H3 submission uses only the approved first frame and action text', () => {
  assert.equal(commands.length, 3);
  const payload = cli.parseCreateArgs(args('create'));
  const { body, localUploads } = cli.validateCreateVideoParams(payload, { allowLocalPaths: true });
  assert.equal(body.model, 'MiniMax-H3');
  assert.equal(body.ratio, 'adaptive');
  assert.deepEqual(localUploads.map(x => x.rawPath), [values['"$FRAME"']]);
  assert.deepEqual(body.content, [
    { type: 'image_url', role: 'first_frame', image_url: { url: values['"$FRAME"'] } },
    { type: 'text', text: values['"$PROMPT"'] },
  ]);
});

test('download and recovery refer to the same existing task', () => {
  const wait = cli.parseWaitArgs(args('wait'));
  assert.equal(wait.taskId, values['"$TASK"']);
  assert.equal(wait.outPath, values['"$OUT"']);
  assert.deepEqual(args('query'), [wait.taskId]);
});
