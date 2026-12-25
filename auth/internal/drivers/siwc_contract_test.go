package drivers

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// The gateway forwards each fixture's chatgpt_body to auth for a ChatGPT request
// (gateway/test/chatgpt-contract.test.mjs checks that side). auth must accept it,
// so the two sides cannot drift apart unnoticed.
func TestChatGPTContractFixturesPassTheAllowlist(t *testing.T) {
	paths, err := filepath.Glob(filepath.Join("..", "..", "..", "testdata", "chatgpt-requests", "*.json"))
	if err != nil || len(paths) == 0 {
		t.Fatalf("no contract fixtures found: %v", err)
	}
	for _, path := range paths {
		t.Run(filepath.Base(path), func(t *testing.T) {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var fixture struct {
				ChatGPTBody json.RawMessage `json:"chatgpt_body"`
			}
			if err := json.Unmarshal(raw, &fixture); err != nil || len(fixture.ChatGPTBody) == 0 {
				t.Fatalf("invalid fixture: %v", err)
			}
			if _, err := validateResponsesPayload(fixture.ChatGPTBody, siwcTestMaxChars); err != nil {
				t.Fatalf("auth rejects what the gateway sends: %v", err)
			}
		})
	}
}
