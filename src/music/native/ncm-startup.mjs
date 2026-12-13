// Only the pinned ncm-cli child loads this file. Its optional startup requests
// can otherwise consume three 3s timeouts before a single catalog operation.
const original = globalThis.fetch;
const localConfig = process.argv[2] === 'config';
const optional = new Set([
  'api.ipify.org/', 'api.ip.sb/jsonip', 'ifconfig.me/ip',
  'registry.npmjs.org/@music163/ncm-cli/latest',
]);

globalThis.fetch = async function (input, init) {
  const url = new URL(input instanceof Request ? input.url : input);
  if (!optional.has(url.hostname + url.pathname)) return original(input, init);
  if (localConfig) throw new Error('Offline configuration');
  // Let the CLI use its own network-failure path. Never invent an IP, a
  // version response or an authorization result. Preserve earlier aborts.
  const deadline = AbortSignal.timeout(400);
  const outer = init?.signal ?? input?.signal;
  const signal = outer ? AbortSignal.any([outer, deadline]) : deadline;
  return original(input, {...init, signal});
};
