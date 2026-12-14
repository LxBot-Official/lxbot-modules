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
console.log(JSON.stringify(result, null, 2));
