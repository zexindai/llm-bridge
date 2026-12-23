// Codex compatibility layer (DESIGN §13). Enabled per client with "compat": ["codex"].
// Every rule here exists because of verified Codex behavior; the core stays standard-only.
import { json, object } from '../../utils.mjs';
import { catalogForClient, catalogPath, catalogQueryAllowed } from './catalog.mjs';
import { customToolsAsFunctions } from './custom-tools.mjs';
import { searchHooks } from './search.mjs';

// AI Platform MaaS models verified to reject standard Chat custom tools (DESIGN §15 item 11).
// Codex sends apply_patch as a freeform custom tool, so emulate it with a function there.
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
          searchModel: client.searchModel,
          setSearchModel: responsesOptions.setSearchModel,
        });
        return relayResponses(req, res, config, { ...responsesOptions, hooks });
      },
    },
  },
});
