import { readFileSync } from 'node:fs';

let methods;
function catalog() {
  if (!methods) {
    methods = JSON.parse(readFileSync(new URL('methods.json', import.meta.url)));
    methods.graphql = {
      method: 'POST',
      path: '/graphql',
      required: ['query'],
      optional: ['variables', 'operationName', 'extensions'],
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
    if (typeof name !== 'string') throw Error('Unknown GitHub method');
    const route = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/(?!\/)[^\s\\#]*)$/i.exec(name);
    const op = route
      ? { method: route[1].toUpperCase(), path: route[2] }
      : Object.hasOwn(catalog(), name) && catalog()[name];
    if (!op || !allowed(op)) throw Error('Unknown GitHub method');
    return structuredClone(op);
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
      const { headers, responseType, ...args } = params;
      const options = { method: op.method };
      if (op.contentTypes && args.body !== undefined) {
        options.headers = new Headers(headers);
        if (!options.headers.has('Content-Type')) options.headers.set('Content-Type', op.contentTypes[0]);
      } else if (headers !== undefined) options.headers = headers;
      if (responseType !== undefined) {
        if (responseType !== 'response') throw Error('Expected responseType "response"');
        options.responseType = responseType;
      }
      if (name === 'graphql') return api(op.path, { ...options, body: args });
      const fields = new Set(['query', 'body']);
      const path = op.path.replace(/\{([^}]+)\}/g, (_, key) => {
        fields.add(key);
        if (!Object.hasOwn(args, key)) throw Error(`Missing path parameter: ${key}`);
        const value = args[key];
        return op.multi?.includes(key) && typeof value === 'string'
          ? value.split('/').map(segment).join('/')
          : segment(value);
      });
      if (new URL(path, 'https://api.github.com').href !== `https://api.github.com${path}`)
        throw Error('Invalid GitHub path');
      for (const key of Object.keys(args))
        if (!fields.has(key)) throw Error(`Unexpected parameter: ${key}`);
      const { query = {}, body } = args;
      if (body !== undefined && ['GET', 'HEAD'].includes(op.method))
        throw Error(`Unexpected ${op.method} body`);
      if (!query || typeof query !== 'object' || Array.isArray(query))
        throw Error('Expected query object');
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        for (const item of Array.isArray(value) ? value : [value]) {
          if (!['string', 'boolean', 'number'].includes(typeof item))
            throw Error(`Invalid query parameter: ${key}`);
          search.append(key, String(item));
        }
      }
      const separator = path.includes('?') ? '&' : '?';
      return api(path + (search.size ? `${separator}${search}` : ''), { ...options, body });
    },
  };
}
