import { SealedIntake } from './intake.mjs';

export function handler(store) {
  const intake = store ? new SealedIntake(store) : undefined;
  return async (request, response) => {
    const send = (status, data) => {
      response.writeHead(status, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      response.end(JSON.stringify(data));
    };
    try {
      if (request.method === 'GET' && request.url === '/health') return send(200, { ok: true });
      if (!store) return send(503, { error: 'unavailable' });
      if (request.method === 'GET' && request.url === '/status')
        return send(200, await store.status());
      if (
        request.method !== 'POST' ||
        !['/metadata', '/revoke', '/sealed-input', '/consume'].includes(request.url)
      )
        return send(404, { error: 'not_found' });
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > (request.url === '/sealed-input' ? 32 * 1024 : 256)) {
          send(413, { error: 'invalid_request' });
          request.resume();
          return;
        }
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (request.url === '/sealed-input') return send(200, await intake.request(input));
      if (request.url === '/consume') {
        const fields = Object.hasOwn(input, 'expectedVersion')
          ? ['id', 'expectedVersion']
          : ['id'];
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          Object.keys(input).length !== fields.length ||
          fields.some((key) => !Object.hasOwn(input, key)) ||
          (Object.hasOwn(input, 'expectedVersion') &&
            (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1))
        )
          throw new Error();
        const secret = await store.retrieveSecret(input.id);
        if (input.expectedVersion !== undefined && secret.version !== input.expectedVersion)
          throw new Error();
        return send(200, {
          id: secret.id,
          version: secret.version,
          status: secret.status,
          value: secret.value.toString('base64'),
        });
      }
      const fields = request.url === '/metadata' ? ['id'] : ['id', 'version'];
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        Object.keys(input).length !== fields.length ||
        fields.some((key) => !Object.hasOwn(input, key))
      )
        throw new Error();
      send(
        200,
        request.url === '/metadata'
          ? await store.metadata(input.id)
          : await store.revoke(input.id, input.version),
      );
    } catch {
      send(400, { error: 'operation_rejected' });
    }
  };
}
