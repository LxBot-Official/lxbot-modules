import { createClient } from '../../plugins/github_client/index.mjs';

const [action, name, json, ...extra] = process.argv.slice(2);
const github = createClient();
if (
  extra.length ||
  !['list', 'describe', 'call'].includes(action) ||
  (action !== 'call' && json !== undefined)
)
  throw Error('Expected list [filter], describe <method> or call <method> [JSON]');
const result =
  action === 'call'
    ? await github.call(name, json === undefined ? {} : JSON.parse(json))
    : github[action](name);
if (result instanceof Response) {
  console.error(JSON.stringify({ status: result.status, headers: Object.fromEntries(result.headers) }));
  if (result.body) {
    const { pipeline } = await import('node:stream/promises');
    await pipeline(result.body, process.stdout);
  }
  if (!result.ok) process.exitCode = 1;
} else {
  console.log(JSON.stringify(result, null, 2));
}
