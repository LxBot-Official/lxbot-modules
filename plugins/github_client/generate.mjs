import { writeFileSync } from 'node:fs';

const revision = '0c949b6ae5e662b4f8bbb697f0a73bb543e400fc';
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
    if (!['get', 'post', 'put', 'patch', 'delete'].includes(verb) || !op.operationId) continue;
    const params = [...(operations.parameters ?? []), ...(op.parameters ?? [])].map(resolve);
    const request = resolve(op.requestBody);
    const schema = resolve(request?.content?.['application/json']?.schema);
    if (request && !schema && (verb !== 'get' || request.required)) continue;
    if (params.some((param) => param.required && !['query', 'path'].includes(param.in))) continue;
    if (
      !Object.entries(op.responses).some(
        ([status, response]) =>
          status.startsWith('2') &&
          (status === '204' ||
            Object.keys(resolve(response)?.content ?? {}).some((key) => key.endsWith('json'))),
      )
    )
      continue;
    const name = op.operationId.replace('/', '.');
    if (Object.hasOwn(methods, name)) throw Error(name);
    const query = params.filter((param) => param.in === 'query');
    const multi = params.filter((param) => param['x-multi-segment']).map((param) => param.name);
    methods[name] = {
      method: verb.toUpperCase(),
      path,
      ...(multi.length && { multi }),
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
