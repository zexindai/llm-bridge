package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func adminRequest(t *testing.T, h http.Handler, method, target string) (int, http.Header, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, "http://unix/placeholder", nil)
	req.RequestURI = target
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var body map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	return rec.Code, rec.Header(), body
}

func errorCode(body map[string]any) any {
	if e, ok := body["error"].(map[string]any); ok {
		return e["code"]
	}
	return body["code"]
}

func TestAdminHandlerRoutes(t *testing.T) {
	h := NewAdminHandler(RouterOptions{Registry: buildTestRegistry(t, nil)})

	for _, tc := range []struct {
		method, target string
		status         int
		code           string
		allow          string
	}{
		{http.MethodGet, "/healthz", http.StatusOK, "", ""},
		{http.MethodPost, "/healthz", http.StatusMethodNotAllowed, "method_not_allowed", http.MethodGet},
		{http.MethodGet, "/admin/upstreams/gcp-ai-platform-1/status", http.StatusOK, "", ""},
		{http.MethodGet, "/admin/upstreams/chatgpt-personal/status", http.StatusOK, "", ""},
		{http.MethodPost, "/admin/upstreams/gcp-ai-platform-1/status", http.StatusMethodNotAllowed, "method_not_allowed", http.MethodGet},
		{http.MethodGet, "/admin/upstreams/missing/status", http.StatusNotFound, "unknown_upstream", ""},
		{http.MethodGet, "/admin/upstreams/chatgpt-personal/refresh", http.StatusMethodNotAllowed, "method_not_allowed", http.MethodPost},
		{http.MethodPost, "/admin/upstreams/missing/refresh", http.StatusNotFound, "unknown_upstream", ""},
		{http.MethodPost, "/admin/upstreams/gcp-ai-studio-3/refresh", http.StatusBadRequest, "unsupported_operation", ""},
		{http.MethodPost, "/admin/upstreams/chatgpt-personal/refresh", http.StatusUnauthorized, "not_connected", ""},
		{http.MethodGet, "/admin/upstreams/chatgpt-personal/revoke", http.StatusMethodNotAllowed, "method_not_allowed", http.MethodPost},
		{http.MethodPost, "/admin/upstreams/missing/revoke", http.StatusNotFound, "unknown_upstream", ""},
		{http.MethodPost, "/admin/upstreams/gcp-ai-platform-1/revoke", http.StatusBadRequest, "unsupported_operation", ""},
		{http.MethodGet, "/admin/upstreams/gcp-ai-platform-1/delete", http.StatusNotFound, "not_found", ""},
		{http.MethodGet, "/admin/upstreams/gcp-ai-platform-1", http.StatusNotFound, "not_found", ""},
		{http.MethodGet, "/admin/upstreams//status", http.StatusBadRequest, "invalid_request", ""},
		{http.MethodGet, "/admin/upstreams/gcp-ai-platform-1/status/extra", http.StatusNotFound, "not_found", ""},
		{http.MethodGet, "/admin/other", http.StatusNotFound, "not_found", ""},
		{http.MethodGet, "/admin/upstreams/gcp-ai-platform-1/../status", http.StatusBadRequest, "invalid_request", ""},
		{http.MethodGet, "https://evil.invalid/healthz", http.StatusBadRequest, "invalid_request", ""},
	} {
		status, header, body := adminRequest(t, h, tc.method, tc.target)
		if status != tc.status {
			t.Fatalf("%s %s: status %d, want %d (%v)", tc.method, tc.target, status, tc.status, body)
		}
		if tc.code != "" && errorCode(body) != tc.code {
			t.Fatalf("%s %s: code %v, want %s (%v)", tc.method, tc.target, errorCode(body), tc.code, body)
		}
		if tc.allow != "" && header.Get("Allow") != tc.allow {
			t.Fatalf("%s %s: Allow %q, want %q", tc.method, tc.target, header.Get("Allow"), tc.allow)
		}
	}

	// Status bodies: the API-key slot names its secret variable (never the value); OAuth reports its connection.
	_, _, apiKey := adminRequest(t, h, http.MethodGet, "/admin/upstreams/gcp-ai-platform-1/status")
	if apiKey["secret_env"] != "KEY_AI_PLATFORM" || apiKey["connection"] != "configured" {
		t.Fatalf("unexpected API-key status: %v", apiKey)
	}
	raw, _ := json.Marshal(apiKey)
	if strings.Contains(string(raw), "ai-platform-secret-xyz") {
		t.Fatalf("status leaked the secret: %s", raw)
	}
	_, _, oauth := adminRequest(t, h, http.MethodGet, "/admin/upstreams/chatgpt-personal/status")
	if oauth["connection"] != "disconnected" {
		t.Fatalf("unexpected OAuth status: %v", oauth)
	}
}

func TestAdminHandlerRevokeOnDisconnectedSlotAndFailingHealthCheck(t *testing.T) {
	h := NewAdminHandler(RouterOptions{Registry: buildTestRegistry(t, nil)})
	status, _, body := adminRequest(t, h, http.MethodPost, "/admin/upstreams/chatgpt-personal/revoke")
	if status != http.StatusOK {
		t.Fatalf("revoke on a disconnected slot: status %d (%v)", status, body)
	}

	unhealthy := NewAdminHandler(RouterOptions{HealthCheck: func(context.Context) error { return errors.New("storage") }})
	if status, _, body := adminRequest(t, unhealthy, http.MethodGet, "/healthz"); status != http.StatusServiceUnavailable || errorCode(body) != "unhealthy" {
		t.Fatalf("failing health check: status %d (%v)", status, body)
	}
	if status, _, body := adminRequest(t, unhealthy, http.MethodGet, "/admin/upstreams/x/status"); status != http.StatusNotFound || errorCode(body) != "unknown_upstream" {
		t.Fatalf("handler without a registry: status %d (%v)", status, body)
	}
}
