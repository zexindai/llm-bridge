package drivers

import (
	"context"
	"net/http"
	"net/url"

	"llm-bridge/auth/internal/config"
	"llm-bridge/auth/internal/egress"
)

const defaultAIStudioOrigin = "https://generativelanguage.googleapis.com"

type googleAIStudioDriver struct {
	upstream *config.Upstream
	proxy    *egress.Proxy
	origin   *url.URL
}

func newGoogleAIStudioDriver(up *config.Upstream, proxy *egress.Proxy, overrides map[string]string) (*googleAIStudioDriver, error) {
	origin, err := resolveOriginURL(defaultAIStudioOrigin, overrides)
	if err != nil {
		return nil, err
	}
	return &googleAIStudioDriver{
		upstream: up,
		proxy:    proxy,
		origin:   origin,
	}, nil
}

func (d *googleAIStudioDriver) Slot() string       { return d.upstream.Slot }
func (d *googleAIStudioDriver) Protocol() string   { return d.upstream.Protocol }
func (d *googleAIStudioDriver) AuthType() string   { return d.upstream.Auth.Type }
func (d *googleAIStudioDriver) Visibility() string { return d.upstream.Visibility }

func (d *googleAIStudioDriver) Status(context.Context) (any, error) {
	return APIKeyStatus{
		Slot:       d.upstream.Slot,
		AuthType:   config.AuthTypeAPIKey,
		Connection: "configured",
	}, nil
}

func (d *googleAIStudioDriver) AdminStatus(context.Context) (any, error) {
	return APIKeyAdminStatus{
		Slot:       d.upstream.Slot,
		Protocol:   d.upstream.Protocol,
		Vendor:     d.upstream.Vendor,
		Visibility: d.upstream.Visibility,
		AuthType:   config.AuthTypeAPIKey,
		Connection: "configured",
		SecretEnv:  d.upstream.Auth.SecretEnv,
	}, nil
}

func (d *googleAIStudioDriver) ServeEgress(w http.ResponseWriter, r *http.Request, upstreamPath string) {
	target, ok := d.resolveTarget(upstreamPath)
	if !ok {
		egress.WriteJSONError(w, http.StatusNotFound, "path_not_allowed", "fix_request", "upstream path is not allowed for ai-studio")
		return
	}
	d.proxy.Serve(w, r, target)
}

func (d *googleAIStudioDriver) resolveTarget(upstreamPath string) (egress.Target, bool) {
	if upstreamPath == "/openai/chat/completions" {
		return egress.Target{
			URL:          buildTargetURL(d.origin, "/v1beta/openai/chat/completions"),
			InjectHeader: "Authorization",
			InjectValue:  "Bearer " + d.upstream.Secret,
		}, true
	}

	target, ok := googleGenerationURL(d.origin, "/v1beta", upstreamPath)
	if !ok {
		model, action, valid := googleModelAction(upstreamPath)
		if !valid || (action != "countTokens" && action != "embedContent") {
			return egress.Target{}, false
		}
		target = buildTargetURL(d.origin, "/v1beta/models/"+model+":"+action)
	}
	return egress.Target{
		URL:          target,
		InjectHeader: "x-goog-api-key",
		InjectValue:  d.upstream.Secret,
	}, true
}
