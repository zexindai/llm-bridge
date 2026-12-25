package drivers

import (
	"context"
	"crypto/sha256"
	"sync"
	"time"
)

// Each driver owns one catalog. Only a positive match for the current access
// token and pairing may skip a lookup. TTL zero shares in-flight work only.
type modelCatalog struct {
	mu      sync.Mutex
	current *catalogLookup
}

type catalogLookup struct {
	key     [32]byte
	done    chan struct{}
	cancel  context.CancelFunc
	waiters int
	models  []ModelEntry
	err     error
	expires time.Time
}

func (c *modelCatalog) invalidate() {
	c.mu.Lock()
	c.current = nil
	c.mu.Unlock()
}

// An empty slug forces a live lookup for models and probe commands.
func (d *openAISIWCDriver) lookupCatalog(ctx context.Context, token, transfer, slug string) ([]ModelEntry, string, error) {
	if err := ctx.Err(); err != nil {
		return nil, "miss", err
	}
	key := sha256.Sum256([]byte(transfer + "\x00" + token))
	c := &d.catalog
	c.mu.Lock()
	f := c.current
	if f != nil && f.key != key {
		f = nil
	}
	if f != nil && !f.expires.IsZero() {
		if slug != "" && time.Now().Before(f.expires) && containsSlug(f.models, slug) {
			c.mu.Unlock()
			return f.models, "hit", nil
		}
		f = nil
	}
	source := "shared"
	if f == nil {
		source = "miss"
		// No caller owns the shared request. Cancel only when all waiters leave.
		fetchCtx, cancel := context.WithCancel(context.Background())
		f = &catalogLookup{key: key, done: make(chan struct{}), cancel: cancel}
		c.current = f
		go d.fetchCatalog(fetchCtx, token, f)
	}
	f.waiters++
	c.mu.Unlock()

	select {
	case <-ctx.Done():
		c.mu.Lock()
		f.waiters--
		if f.waiters == 0 && f.expires.IsZero() {
			if c.current == f {
				c.current = nil
			}
			f.cancel()
		}
		c.mu.Unlock()
		return nil, source, ctx.Err()
	case <-f.done:
		return f.models, source, f.err
	}
}

func (d *openAISIWCDriver) fetchCatalog(ctx context.Context, token string, f *catalogLookup) {
	defer f.cancel()
	models, err := d.listModelsWithToken(ctx, token)
	c := &d.catalog
	c.mu.Lock()
	defer c.mu.Unlock()
	f.models, f.err = models, err
	ttl := d.upstream.CatalogTTLSeconds
	if ttl > 0 && err == nil {
		f.expires = time.Now().Add(time.Duration(ttl) * time.Second)
	} else if c.current == f {
		c.current = nil
	}
	close(f.done)
}
