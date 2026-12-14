import { readFileSync } from 'node:fs';

let methods;
function catalog() {
  if (!methods) {
    methods = JSON.parse(readFileSync(new URL('methods.json', import.meta.url)));
    methods.graphql = {
      method: 'POST',
      path: '/graphql',
      required: ['query'],
      optional: ['variables', 'operationName'],
    };
  }
  return methods;
}

function segment(value) {
  if (
    (!Number.isSafeInteger(value) && typeof value !== 'string') ||
    !String(value).trim() ||
    value === '.' ||
    value === '..' ||
    String(value).includes('\\')
  )
    throw Error('Invalid GitHub path parameter');
  return encodeURIComponent(value);
}

export function rpc(api, allowed = () => true) {
  function describe(name) {
    if (typeof name !== 'string' || !Object.hasOwn(catalog(), name) || !allowed(catalog()[name]))
      throw Error('Unknown GitHub method');
    return structuredClone(catalog()[name]);
  }
  return {
    list(filter = '') {
      return Object.keys(catalog()).filter((name) => name.includes(filter) && allowed(catalog()[name]));
    },
    describe,
    async call(name, params = {}) {
      const op = describe(name);
      if (!params || typeof params !== 'object' || Array.isArray(params))
        throw Error('Expected named arguments');
      if (name === 'graphql') {
        if (typeof params.query !== 'string' || !params.query.trim())
          throw Error('Expected a GraphQL query');
        for (const key of Object.keys(params))
          if (!op.required.includes(key) && !op.optional.includes(key))
            throw Error(`Unexpected parameter: ${key}`);
        return api('/graphql', { method: 'POST', body: params });
      }
      const fields = new Set();
      const path = op.path.replace(/\{([^}]+)\}/g, (_, key) => {
        fields.add(key);
        if (!Object.hasOwn(params, key)) throw Error(`Missing path parameter: ${key}`);
        const value = params[key];
        return op.multi?.includes(key) && typeof value === 'string'
          ? value.split('/').map(segment).join('/')
          : segment(value);
      });
      if (op.query) fields.add('query');
      if (op.body) fields.add('body');
      for (const key of Object.keys(params))
        if (!fields.has(key)) throw Error(`Unexpected parameter: ${key}`);
      const { query = {}, body } = params;
      if (!query || typeof query !== 'object' || Array.isArray(query))
        throw Error('Expected query object');
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (!op.query?.includes(key)) throw Error(`Unknown query parameter: ${key}`);
        for (const item of Array.isArray(value) ? value : [value]) {
          if (!['string', 'boolean', 'number'].includes(typeof item))
            throw Error(`Invalid query parameter: ${key}`);
          search.append(key, String(item));
        }
      }
      for (const key of op.requiredQuery ?? [])
        if (!search.has(key)) throw Error(`Missing query parameter: ${key}`);
      if (op.body?.required && body == null) throw Error('Missing body');
      if (body != null)
        for (const key of op.body?.requiredKeys ?? []) {
          if (!Object.hasOwn(body, key)) throw Error(`Missing body field: ${key}`);
        }
      return api(path + (search.size ? `?${search}` : ''), { method: op.method, body });
    },
  };
}
