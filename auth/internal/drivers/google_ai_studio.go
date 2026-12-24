package drivers

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"

	"llm-bridge/auth/internal/config"
	"llm-bridge/auth/internal/egress"
	"llm-bridge/auth/internal/oidc"
)

const (
	defaultAIStudioOrigin   = "https://generativelanguage.googleapis.com"
	maxAIStudioCatalogPages = 10
	maxAIStudioCatalogBytes = 4 << 20
)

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

// ListModels returns the AI Studio model catalog with official display names.
func (d *googleAIStudioDriver) ListModels(ctx context.Context) ([]ModelEntry, error) {
	out := []ModelEntry{}
	pageToken := ""
	for page := 0; page < maxAIStudioCatalogPages; page++ {
		target := buildTargetURL(d.origin, "/v1beta/models")
		query := url.Values{"pageSize": {"1000"}}
		if pageToken != "" {
			query.Set("pageToken", pageToken)
		}
		target.RawQuery = query.Encode()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
		if err != nil {
			return nil, oidc.NewFailure("model_catalog_unavailable")
		}
		req.Header.Set("x-goog-api-key", d.upstream.Secret)
		resp, err := d.proxy.Client().Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, oidc.NewFailure("model_catalog_unavailable")
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, maxAIStudioCatalogBytes+1))
		_ = resp.Body.Close()
		if readErr != nil || len(body) > maxAIStudioCatalogBytes || resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, oidc.NewFailure("model_catalog_unavailable")
		}
		var doc struct {
			Models []struct {
				Name        string `json:"name"`
				DisplayName string `json:"displayName"`
			} `json:"models"`
			NextPageToken string `json:"nextPageToken"`
		}
		if err := json.Unmarshal(body, &doc); err != nil {
			return nil, oidc.NewFailure("invalid_model_catalog")
		}
		for _, m := range doc.Models {
			slug, ok := strings.CutPrefix(m.Name, "models/")
			if !ok || !isModelSlug(slug) || strings.TrimSpace(m.DisplayName) == "" {
				continue
			}
			out = append(out, ModelEntry{Slug: slug, DisplayName: m.DisplayName})
		}
		if doc.NextPageToken == "" {
			break
		}
		pageToken = doc.NextPageToken
	}
	return out, nil
}
