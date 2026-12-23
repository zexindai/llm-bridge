export const catalogPath = '/v1/codex/models';

export function catalogQueryAllowed(url) {
  const params = new URL(url, 'http://bridge.invalid').searchParams;
  const versions = params.getAll('client_version');
  return [...params.keys()].every(name => name === 'client_version')
    && versions.length <= 1
    && versions.every(value => value.length <= 64 && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(value));
}
