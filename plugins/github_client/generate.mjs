import { writeFileSync } from 'node:fs';

const latest = await fetch('https://api.github.com/repos/github/rest-api-description/commits/main');
if (!latest.ok) throw Error(`GitHub OpenAPI revision: ${latest.status}`);
const { sha: revision } = await latest.json();
if (!/^[0-9a-f]{40}$/.test(revision)) throw Error('Invalid OpenAPI revision');
const base = `https://raw.githubusercontent.com/github/rest-api-description/${revision}`;
async function download(path) {
  const response = await fetch(`${base}/${path}`);
  if (!response.ok) throw Error(`GitHub OpenAPI: ${response.status}`);
  return response.text();
}

const spec = JSON.parse(await download('descriptions/api.github.com/api.github.com.json'));
const license = await download('LICENSE.md');
const resolve = (value) =>
  value?.$ref
    ? value.$ref
        .slice(2)
        .split('/')
        .reduce((node, key) => node[key], spec)
    : value;
const methods = {};
for (const [path, operations] of Object.entries(spec.paths)) {
  for (const [verb, op] of Object.entries(operations)) {
    if (!op.operationId || op.servers?.every(server => server.url !== 'https://api.github.com')) continue;
    if (!Object.keys(op.responses).some(status => /^[23]/.test(status))) continue;
    const params = [...(operations.parameters ?? []), ...(op.parameters ?? [])].map(resolve);
    const request = resolve(op.requestBody);
    const schema = resolve(request?.content?.['application/json']?.schema);
    const name = op.operationId.replace('/', '.');
    if (Object.hasOwn(methods, name)) throw Error(name);
    const query = params.filter((param) => param.in === 'query');
    const multi = params.filter((param) => param['x-multi-segment']).map((param) => param.name);
    methods[name] = {
      method: verb.toUpperCase(),
      path,
      ...(multi.length && { multi }),
      ...(request && !schema && { contentTypes: Object.keys(request.content) }),
      ...(query.length && { query: query.map((param) => param.name) }),
      ...(query.some((param) => param.required) && {
        requiredQuery: query.filter((param) => param.required).map((param) => param.name),
      }),
      ...(schema && {
        body: {
          required: !!request.required,
          keys: Object.keys(schema.properties ?? {}),
          requiredKeys: schema.required ?? [],
        },
      }),
    };
  }
}
if (!methods['repos.get'] || !methods['issues.create'] || !license.includes('MIT License'))
  throw Error('Unexpected specification');
writeFileSync(new URL('LICENSE.openapi', import.meta.url), license);
writeFileSync(
  new URL('methods.json', import.meta.url),
  '{\n' +
    Object.entries(methods)
      .sort()
      .map(([name, method]) => `  ${JSON.stringify(name)}: ${JSON.stringify(method)}`)
      .join(',\n') +
    '\n}\n',
);
