package drivers

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"llm-bridge/auth/internal/config"
)

const catalogBody = `{"models":[{"slug":"gpt-5.3-codex","display_name":"Codex","visibility":"list"}]}`

func TestCatalogScopeAndExpiry(t *testing.T) {
	var calls atomic.Int32
	var fail atomic.Bool
	d, _, cleanup := setupSIWCDriver(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if fail.Load() {
			w.WriteHeader(500)
			return
		}
		_, _ = io.WriteString(w, catalogBody)
	}, 4, 2000)
	defer cleanup()
	check := func(token, transfer, slug, want string) {
		t.Helper()
		_, source, err := d.lookupCatalog(t.Context(), token, transfer, slug)
		if err != nil || source != want {
			t.Fatalf("want %s, got %s: %v", want, source, err)
		}
	}
	const slug = "gpt-5.3-codex"
	check("token", "first", slug, "miss")
	check("token", "first", slug, "miss")
	d.upstream.CatalogTTLSeconds = 10
	check("token", "first", slug, "miss")
	check("token", "first", slug, "hit")
	check("token", "second", slug, "miss")
	check("new-token", "second", slug, "miss")
	check("new-token", "second", "hidden", "miss")
	check("new-token", "second", "", "miss")
	d.catalog.mu.Lock()
	d.catalog.current.expires = time.Now().Add(-time.Second)
	d.catalog.mu.Unlock()
	fail.Store(true)
	if models, _, err := d.lookupCatalog(t.Context(), "new-token", "second", slug); err == nil || models != nil {
		t.Fatal("used stale catalog after failure")
	}
	fail.Store(false)
	check("new-token", "second", slug, "miss")
	if calls.Load() != 9 {
		t.Fatalf("got %d upstream calls", calls.Load())
	}
}

func TestCatalogConcurrentCancellation(t *testing.T) {
	var calls atomic.Int32
	started, release := make(chan struct{}), make(chan struct{})
	d, _, cleanup := setupSIWCDriver(t, func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
		}
		select {
		case <-release:
			_, _ = io.WriteString(w, catalogBody)
		case <-r.Context().Done():
		}
	}, 4, 2000)
	defer cleanup()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	first, stop := context.WithCancel(ctx)
	defer stop()
	result := make(chan error, 1)
	go func() { _, _, err := d.lookupCatalog(first, "token", "session", "model"); result <- err }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("lookup did not start")
	}
	joined := make(chan string, 1)
	go func() {
		models, source, err := d.lookupCatalog(ctx, "token", "session", "model")
		if err != nil || len(models) != 1 {
			joined <- "failed"
			return
		}
		joined <- source
	}()
	for {
		d.catalog.mu.Lock()
		f := d.catalog.current
		ready := f != nil && f.waiters == 2
		d.catalog.mu.Unlock()
		if ready {
			break
		}
		if ctx.Err() != nil {
			t.Fatal("second waiter did not join")
		}
		time.Sleep(time.Millisecond)
	}
	stop()
	if err := <-result; err != context.Canceled {
		t.Fatalf("unexpected result: %v", err)
	}
	close(release)
	if source := <-joined; source != "shared" || calls.Load() != 1 {
		t.Fatalf("source=%s calls=%d", source, calls.Load())
	}
}

func TestCatalogCancelsWhenLastWaiterLeaves(t *testing.T) {
	started, stopped := make(chan struct{}), make(chan struct{})
	d, _, cleanup := setupSIWCDriver(t, func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
		close(stopped)
	}, 4, 2000)
	defer cleanup()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	go func() {
		select {
		case <-started:
			cancel()
		case <-ctx.Done():
		}
	}()
	_, _, err := d.lookupCatalog(ctx, "token", "session", "model")
	if err != context.Canceled {
		t.Fatalf("expected cancellation: %v", err)
	}
	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("orphaned fetch")
	}
}

func TestCatalogChecksEachGenerationAndReportsTimings(t *testing.T) {
	var gets, posts atomic.Int32
	d, _, cleanup := setupSIWCDriver(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			gets.Add(1)
			_, _ = io.WriteString(w, catalogBody)
			return
		}
		posts.Add(1)
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = io.WriteString(w, "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n")
	}, 4, 2000)
	defer cleanup()
	d.upstream.CatalogTTLSeconds = 10
	for _, tc := range []struct {
		slug, source string
		status       int
	}{
		{"gpt-5.3-codex", "miss", 200}, {"gpt-5.3-codex", "hit", 200}, {"hidden", "miss", 400},
	} {
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"model":"`+tc.slug+`","input":[{"role":"user","content":"hi"}]}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		d.ServeEgress(rec, req, "/v1/responses")
		if rec.Code != tc.status || rec.Header().Get("X-Bridge-Catalog") != tc.source {
			t.Fatalf("status=%d headers=%v", rec.Code, rec.Header())
		}
		for _, name := range []string{"X-Bridge-Token-Ms", "X-Bridge-Catalog-Ms", "X-Bridge-Generation-Headers-Ms"} {
			if rec.Code == 200 && rec.Header().Get(name) == "" {
				t.Errorf("missing %s", name)
			}
		}
	}
	if gets.Load() != 2 || posts.Load() != 2 {
		t.Fatalf("GET=%d POST=%d", gets.Load(), posts.Load())
	}
}

// Compare live and cached lookups with the same local HTTP catalog.
func BenchmarkCatalogLookup(b *testing.B) {
	for _, tc := range []struct {
		name string
		ttl  int
	}{{"live", 0}, {"cached", 10}} {
		b.Run(tc.name, func(b *testing.B) {
			var calls atomic.Int64
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				_, _ = io.WriteString(w, catalogBody)
			}))
			defer srv.Close()
			origin, err := url.Parse(srv.URL)
			if err != nil {
				b.Fatal(err)
			}
			d := &openAISIWCDriver{apiOrigin: origin, httpClient: srv.Client(), upstream: &config.Upstream{CatalogTTLSeconds: tc.ttl}}
			for b.Loop() {
				models, _, err := d.lookupCatalog(b.Context(), "test-token", "test-session", "gpt-5.3-codex")
				if err != nil || !containsSlug(models, "gpt-5.3-codex") {
					b.Fatalf("invalid catalog: %v", err)
				}
			}
			b.ReportMetric(float64(calls.Load())/float64(b.N), "GET/op")
		})
	}
}
