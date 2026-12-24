// Codex compatibility layer (DESIGN §13). Enabled per client with "compat": ["codex"].
// Every rule here exists because of verified Codex behavior; the core stays standard-only.
import { json, object } from '../../utils.mjs';
import { catalogForClient, catalogPath, catalogQueryAllowed } from './catalog.mjs';
import { customToolsAsFunctions } from './custom-tools.mjs';
import { searchHooks } from './search.mjs';

// AI Platform MaaS models verified to reject standard Chat custom tools (DESIGN §15 item 11).
// Codex sends apply_patch as a freeform custom tool, so emulate it with a function there.
// Codex front ends identify themselves (verified 2026-12-24, Codex 0.180): originator
// "codex_exec" (exec), "codex_cli_rs" / "codex-tui" (TUI); the user-agent starts with the
// same name followed by "/<version>".
const CODEX_NAME = /^codex(?:[_-][A-Za-z0-9_-]*)?$/;
function detect(req) {
  const originator = req.headers.originator;
  if (typeof originator === 'string') return CODEX_NAME.test(originator.trim());
  const product = String(req.headers['user-agent'] ?? '').split('/')[0].trim();
  return CODEX_NAME.test(product);
}

const rejectsCustomTools = routeMatch => routeMatch.upstream.protocol === 'ai-platform'
  && routeMatch.canonicalModel.startsWith('zai-org/');

function responses() {
  const customTools = customToolsAsFunctions();
  return {
    // Codex 0.180 sends a non-standard top-level client_metadata (thread and turn ids).
    request(body) {
      if (!object(body) || !Object.hasOwn(body, 'client_metadata')) return body;
      const { client_metadata: _dropped, ...rest } = body;
      return rest;
    },
    route(body, routeMatch) {
      return rejectsCustomTools(routeMatch) ? customTools.rewrite(body) : body;
    },
    events: list => customTools.events(list),
    result: response => customTools.result(response),
  };
}

export const codexLayer = Object.freeze({
  name: 'codex',
  detect,
  responses,
  routes: {
    [catalogPath]: {
      method: 'GET',
      queryAllowed: catalogQueryAllowed,
      async handle({ req, res, policy, config, client, authTransport, log, requestId }) {
        req.resume();
        json(res, 200, await catalogForClient({ policy, config, client, authTransport, log, requestId }));
      },
    },
    '/v1/alpha/search': {
      method: 'POST',
      metered: true,
      handle({ req, res, config, policy, client, relayResponses, responsesOptions }) {
        const hooks = searchHooks({
          resolve: model => policy.resolve(client.clientId, model),
          denied: model => policy.deniedModelError(client.clientId, model),
          searchModel: client.searchModel,
          setSearchModel: responsesOptions.setSearchModel,
        });
        return relayResponses(req, res, config, { ...responsesOptions, hooks });
      },
    },
  },
});
