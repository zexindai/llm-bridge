package drivers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const siwcTestMaxChars = 1_000_000

func siwcPayload(fields string) []byte {
	body := `{"model":"gpt-5","input":[{"role":"user","content":"hi"}]`
	if fields != "" {
		body += "," + fields
	}
	return []byte(body + "}")
}

func siwcInput(items string) []byte {
	return []byte(`{"model":"gpt-5","input":[` + items + `]}`)
}

func mustAcceptSIWC(t *testing.T, name string, raw []byte) map[string]any {
	t.Helper()
	v, err := validateResponsesPayload(raw, siwcTestMaxChars)
	if err != nil {
		t.Fatalf("%s: expected accept, got %v for %s", name, err, raw)
	}
	return v.UpstreamBody
}

func mustRejectSIWC(t *testing.T, name string, raw []byte) {
	t.Helper()
	if _, err := validateResponsesPayload(raw, siwcTestMaxChars); err == nil {
		t.Fatalf("%s: expected reject for %s", name, raw)
	}
}

func jsonOf(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestSIWCPayloadTopLevelFieldsAndUpstreamDefaults(t *testing.T) {
	out := mustAcceptSIWC(t, "minimal", siwcPayload(`"instructions":"be brief","stream":false,"store":false,"parallel_tool_calls":true,"prompt_cache_key":"`+strings.Repeat("k", 128)+`"`))
	if out["store"] != false || out["stream"] != true {
		t.Fatalf("upstream must always get store=false and stream=true: %s", jsonOf(t, out))
	}
	if out["instructions"] != "be brief" || out["parallel_tool_calls"] != true {
		t.Fatalf("unexpected upstream body: %s", jsonOf(t, out))
	}

	for name, fields := range map[string]string{
		"store true":                `"store":true`,
		"stream not bool":           `"stream":"yes"`,
		"parallel_tool_calls str":   `"parallel_tool_calls":"true"`,
		"empty instructions":        `"instructions":"  "`,
		"prompt_cache_key too long": `"prompt_cache_key":"` + strings.Repeat("k", 129) + `"`,
		"unknown top-level field":   `"temperature":0.5`,
		"server state field":        `"previous_response_id":"resp_1"`,
	} {
		mustRejectSIWC(t, name, siwcPayload(fields))
	}
	mustRejectSIWC(t, "missing model", []byte(`{"input":[{"role":"user","content":"hi"}]}`))
	mustRejectSIWC(t, "model with space", []byte(`{"model":"gpt 5","input":[{"role":"user","content":"hi"}]}`))
	mustRejectSIWC(t, "missing input", []byte(`{"model":"gpt-5"}`))
	mustRejectSIWC(t, "empty input", []byte(`{"model":"gpt-5","input":[]}`))
	mustRejectSIWC(t, "trailing data", []byte(`{"model":"gpt-5","input":[{"role":"user","content":"hi"}]} {}`))
	mustRejectSIWC(t, "duplicate key", []byte(`{"model":"gpt-5","model":"gpt-5","input":[{"role":"user","content":"hi"}]}`))
}

func TestSIWCPayloadTools(t *testing.T) {
	tools := `"tools":[
		{"type":"function","name":"get_value","description":"d","parameters":{"type":"object","properties":{"a":{"type":"array","items":{"type":"number"}}}},"strict":false,"defer_loading":true},
		{"type":"custom","name":"apply_patch","description":"patch","format":{"type":"grammar","syntax":"lark","definition":"start: \"x\""}},
		{"type":"namespace","name":"web","description":"web tools","tools":[{"type":"function","name":"run"},{"type":"custom","name":"raw"}]},
		{"type":"web_search","search_context_size":"high","external_web_access":true,"user_location":{"type":"approximate","country":"FR"},"filters":{"allowed_domains":["example.com"]}}]`
	out := mustAcceptSIWC(t, "all tool kinds", siwcPayload(tools))
	got := out["tools"].([]any)
	if len(got) != 4 || got[0].(map[string]any)["strict"] != false || got[2].(map[string]any)["tools"].([]any)[1].(map[string]any)["type"] != "custom" {
		t.Fatalf("unexpected sanitized tools: %s", jsonOf(t, got))
	}
	mustAcceptSIWC(t, "web_search_preview", siwcPayload(`"tools":[{"type":"web_search_preview"}]`))

	many := make([]string, 129)
	for i := range many {
		many[i] = `{"type":"function","name":"f"}`
	}
	for name, fields := range map[string]string{
		"server-side tool":            `"tools":[{"type":"file_search","vector_store_ids":["vs_1"]}]`,
		"tool without type":           `"tools":[{"name":"f"}]`,
		"bad function name":           `"tools":[{"type":"function","name":"bad name"}]`,
		"function extra key":          `"tools":[{"type":"function","name":"f","extra":1}]`,
		"parameters not object":       `"tools":[{"type":"function","name":"f","parameters":[]}]`,
		"strict not bool":             `"tools":[{"type":"function","name":"f","strict":"no"}]`,
		"description with NUL":        `"tools":[{"type":"function","name":"f","description":"a\u0000b"}]`,
		"custom format not object":    `"tools":[{"type":"custom","name":"c","format":"lark"}]`,
		"namespace inside namespace":  `"tools":[{"type":"namespace","name":"a","tools":[{"type":"namespace","name":"b","tools":[{"type":"function","name":"f"}]}]}]`,
		"web search inside namespace": `"tools":[{"type":"namespace","name":"a","tools":[{"type":"web_search"}]}]`,
		"empty namespace":             `"tools":[{"type":"namespace","name":"a","tools":[]}]`,
		"bad search context size":     `"tools":[{"type":"web_search","search_context_size":"max"}]`,
		"web search extra key":        `"tools":[{"type":"web_search","bogus":true}]`,
		"tools not array":             `"tools":{}`,
		"too many tools":              `"tools":[` + strings.Join(many, ",") + `]`,
	} {
		mustRejectSIWC(t, name, siwcPayload(fields))
	}
}

func TestSIWCPayloadToolChoice(t *testing.T) {
	for _, choice := range []string{
		`"none"`, `"auto"`, `"required"`,
		`{"type":"function","name":"f"}`,
		`{"type":"custom","name":"apply_patch"}`,
		`{"type":"function","name":"run","namespace":"web"}`,
		`{"type":"web_search"}`,
		`{"type":"allowed_tools","mode":"required","tools":[{"type":"function","name":"f"},{"type":"web_search_preview"}]}`,
	} {
		out := mustAcceptSIWC(t, choice, siwcPayload(`"tool_choice":`+choice))
		if out["tool_choice"] == nil {
			t.Fatalf("%s: tool_choice dropped", choice)
		}
	}
	for name, choice := range map[string]string{
		"unknown string":          `"any"`,
		"allowed_tools mode none": `{"type":"allowed_tools","mode":"none","tools":[{"type":"function","name":"f"}]}`,
		"allowed_tools empty":     `{"type":"allowed_tools","mode":"auto","tools":[]}`,
		"ref extra key":           `{"type":"function","name":"f","strict":true}`,
		"web search ref extra":    `{"type":"web_search","name":"x"}`,
		"server tool ref":         `{"type":"file_search"}`,
		"bad namespace":           `{"type":"function","name":"f","namespace":"a b"}`,
		"number":                  `1`,
	} {
		mustRejectSIWC(t, name, siwcPayload(`"tool_choice":`+choice))
	}
}

func TestSIWCPayloadReasoningTextAndInclude(t *testing.T) {
	for _, effort := range []string{"none", "minimal", "low", "medium", "high", "xhigh", "max"} {
		mustAcceptSIWC(t, "effort "+effort, siwcPayload(`"reasoning":{"effort":"`+effort+`"}`))
	}
	out := mustAcceptSIWC(t, "reasoning summary", siwcPayload(`"reasoning":{"effort":"medium","summary":"auto","generate_summary":"concise"}`))
	if jsonOf(t, out["reasoning"]) != `{"effort":"medium","generate_summary":"concise","summary":"auto"}` {
		t.Fatalf("unexpected reasoning: %s", jsonOf(t, out["reasoning"]))
	}
	if _, has := mustAcceptSIWC(t, "empty reasoning", siwcPayload(`"reasoning":{}`))["reasoning"]; has {
		t.Fatal("an empty reasoning object must not be forwarded")
	}

	out = mustAcceptSIWC(t, "json_schema", siwcPayload(`"text":{"verbosity":"low","format":{"type":"json_schema","name":"ans","schema":{"type":"object"},"description":"d","strict":true}}`))
	if jsonOf(t, out["text"]) != `{"format":{"description":"d","name":"ans","schema":{"type":"object"},"strict":true,"type":"json_schema"},"verbosity":"low"}` {
		t.Fatalf("unexpected text: %s", jsonOf(t, out["text"]))
	}
	mustAcceptSIWC(t, "text format", siwcPayload(`"text":{"format":{"type":"text"}}`))
	mustAcceptSIWC(t, "json_object", siwcPayload(`"text":{"format":{"type":"json_object"}}`))

	out = mustAcceptSIWC(t, "include", siwcPayload(`"include":["reasoning.encrypted_content","web_search_call.action.sources"]`))
	if jsonOf(t, out["include"]) != `["reasoning.encrypted_content","web_search_call.action.sources"]` {
		t.Fatalf("unexpected include: %s", jsonOf(t, out["include"]))
	}

	for name, fields := range map[string]string{
		"bad effort":            `"reasoning":{"effort":"extreme"}`,
		"bad summary":           `"reasoning":{"summary":"full"}`,
		"reasoning extra key":   `"reasoning":{"effort":"low","budget":10}`,
		"reasoning not object":  `"reasoning":"high"`,
		"bad verbosity":         `"text":{"verbosity":"max"}`,
		"text extra key":        `"text":{"format":{"type":"text"},"x":1}`,
		"text format extra key": `"text":{"format":{"type":"json_object","schema":{}}}`,
		"json_schema no schema": `"text":{"format":{"type":"json_schema","name":"a"}}`,
		"json_schema no name":   `"text":{"format":{"type":"json_schema","schema":{}}}`,
		"unknown format":        `"text":{"format":{"type":"xml"}}`,
		"include logprobs":      `"include":["message.output_text.logprobs"]`,
		"include file search":   `"include":["file_search_call.results"]`,
		"include bad entry":     `"include":["a b"]`,
		"include not array":     `"include":"reasoning.encrypted_content"`,
	} {
		mustRejectSIWC(t, name, siwcPayload(fields))
	}
}

func TestSIWCPayloadInputItemsAndContentParts(t *testing.T) {
	png := "data:image/png;base64,iVBORw0KGgo="
	items := strings.Join([]string{
		`{"type":"message","role":"developer","content":[{"type":"input_text","text":"rules"}]}`,
		`{"role":"user","content":[{"type":"input_text","text":"look"},{"type":"input_image","image_url":"` + png + `","detail":"original"},{"type":"input_image","image_url":"https://example.com/a.png"},{"type":"input_file","file_data":"aGVsbG8=","filename":"a.txt","detail":"low"},{"type":"input_file","file_url":"https://example.com/a.pdf"}]}`,
		`{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"think"}],"encrypted_content":"enc"}`,
		`{"type":"message","role":"assistant","id":"msg_1","status":"completed","phase":"final","content":[{"type":"output_text","text":"answer","annotations":[{"type":"url_citation","url":"https://example.com"}]},{"type":"refusal","refusal":"no"}]}`,
		`{"type":"function_call","call_id":"c1","name":"run","namespace":"web","arguments":"{}","id":"fc_1","status":"completed"}`,
		`{"type":"function_call_output","call_id":"c1","output":[{"type":"input_text","text":"done"},{"type":"input_image","image_url":"` + png + `"}]}`,
		`{"type":"custom_tool_call","call_id":"c2","name":"apply_patch","input":"*** Begin Patch"}`,
		`{"type":"custom_tool_call_output","call_id":"c2","output":"ok"}`,
		`{"type":"web_search_call","id":"ws_1","status":"completed","action":{"type":"search","query":"q"}}`,
		`{"type":"additional_tools","role":"developer","tools":[{"type":"function","name":"late"}]}`,
		`{"type":"message","role":"user","content":"plain"}`,
	}, ",")
	out := mustAcceptSIWC(t, "all item kinds", siwcInput(items))
	input := out["input"].([]any)
	if len(input) != 11 {
		t.Fatalf("expected 11 items, got %d", len(input))
	}
	if _, kept := input[1].(map[string]any)["type"]; kept {
		t.Fatal("a message without type must not gain one")
	}
	if input[0].(map[string]any)["type"] != "message" || input[3].(map[string]any)["phase"] != "final" {
		t.Fatalf("unexpected messages: %s", jsonOf(t, input[:4]))
	}

	longID := strings.Repeat("c", 257)
	for name, item := range map[string]string{
		"system role":                `{"role":"system","content":"x"}`,
		"tool role message":          `{"role":"tool","content":"x"}`,
		"missing content":            `{"role":"user"}`,
		"empty text":                 `{"role":"user","content":" "}`,
		"message extra key":          `{"role":"user","content":"x","name":"bob"}`,
		"user phase":                 `{"role":"user","content":"x","phase":"final"}`,
		"input_text extra key":       `{"role":"user","content":[{"type":"input_text","text":"x","cache":true}]}`,
		"input_text from assistant":  `{"role":"assistant","content":[{"type":"input_text","text":"x"}]}`,
		"output_text from user":      `{"role":"user","content":[{"type":"output_text","text":"x"}]}`,
		"refusal from user":          `{"role":"user","content":[{"type":"refusal","refusal":"x"}]}`,
		"image from assistant":       `{"role":"assistant","content":[{"type":"input_image","image_url":"` + png + `"}]}`,
		"image file_id":              `{"role":"user","content":[{"type":"input_image","file_id":"file_1"}]}`,
		"image over http":            `{"role":"user","content":[{"type":"input_image","image_url":"http://example.com/a.png"}]}`,
		"image with credentials":     `{"role":"user","content":[{"type":"input_image","image_url":"https://u:p@example.com/a.png"}]}`,
		"image svg data":             `{"role":"user","content":[{"type":"input_image","image_url":"data:image/svg+xml;base64,PHN2Zz4="}]}`,
		"image bad base64":           `{"role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,***"}]}`,
		"image bad detail":           `{"role":"user","content":[{"type":"input_image","image_url":"` + png + `","detail":"ultra"}]}`,
		"file data and url":          `{"role":"user","content":[{"type":"input_file","file_data":"aGVsbG8=","file_url":"https://example.com/a.pdf"}]}`,
		"file without data":          `{"role":"user","content":[{"type":"input_file","filename":"a.txt"}]}`,
		"file audio data":            `{"role":"user","content":[{"type":"input_file","file_data":"data:audio/mpeg;base64,aGVsbG8="}]}`,
		"file data is a url":         `{"role":"user","content":[{"type":"input_file","file_data":"https://example.com/a.pdf"}]}`,
		"file name with slash":       `{"role":"user","content":[{"type":"input_file","file_data":"aGVsbG8=","filename":"../a.txt"}]}`,
		"file original detail":       `{"role":"user","content":[{"type":"input_file","file_data":"aGVsbG8=","detail":"original"}]}`,
		"unknown part":               `{"role":"user","content":[{"type":"input_audio","data":"x"}]}`,
		"empty parts":                `{"role":"user","content":[]}`,
		"call id too long":           `{"type":"function_call","call_id":"` + longID + `","name":"f","arguments":"{}"}`,
		"call bad name":              `{"type":"function_call","call_id":"c","name":"a b","arguments":"{}"}`,
		"call arguments not string":  `{"type":"function_call","call_id":"c","name":"f","arguments":{}}`,
		"custom call with arguments": `{"type":"custom_tool_call","call_id":"c","name":"f","arguments":"{}"}`,
		"output refusal part":        `{"type":"function_call_output","call_id":"c","output":[{"type":"refusal","refusal":"x"}]}`,
		"output missing":             `{"type":"function_call_output","call_id":"c"}`,
		"reasoning without state":    `{"type":"reasoning","id":"rs_1"}`,
		"reasoning summary not list": `{"type":"reasoning","summary":"x"}`,
		"web search action string":   `{"type":"web_search_call","action":"search"}`,
		"additional tools user role": `{"type":"additional_tools","role":"user","tools":[{"type":"function","name":"f"}]}`,
		"additional web search":      `{"type":"additional_tools","tools":[{"type":"web_search"}]}`,
		"server item":                `{"type":"file_search_call","id":"fs_1"}`,
		"item type not string":       `{"type":1,"role":"user","content":"x"}`,
		"id too long":                `{"role":"user","content":"x","id":"` + strings.Repeat("i", 257) + `"}`,
	} {
		mustRejectSIWC(t, name, siwcInput(item))
	}
}

func TestSIWCPayloadTextLimitAndJSONDepth(t *testing.T) {
	if _, err := validateResponsesPayload(siwcInput(`{"role":"user","content":"abc"},{"role":"user","content":"de"}`), 5); err != nil {
		t.Fatalf("5 characters must fit a limit of 5: %v", err)
	}
	if _, err := validateResponsesPayload(siwcInput(`{"role":"user","content":"abc"},{"role":"user","content":"def"}`), 5); err == nil {
		t.Fatal("6 characters must exceed a limit of 5")
	}
	deep := strings.Repeat(`{"a":`, 70) + `1` + strings.Repeat(`}`, 70)
	mustRejectSIWC(t, "schema too deep", siwcPayload(`"tools":[{"type":"function","name":"f","parameters":`+deep+`}]`))
	mustRejectSIWC(t, "NUL in schema key", siwcPayload(`"tools":[{"type":"function","name":"f","parameters":{"a\u0000":1}}]`))
	mustAcceptSIWC(t, "null and numbers in schema", siwcPayload(`"tools":[{"type":"function","name":"f","parameters":{"default":null,"minimum":-1.5e3}}]`))
}

func TestParseStrictContentLength(t *testing.T) {
	for _, tc := range []struct {
		vals []string
		want int64
		ok   bool
	}{
		{[]string{"0"}, 0, true},
		{[]string{"42"}, 42, true},
		{[]string{" 42 "}, 42, true},
		{[]string{"9999999999"}, 9999999999, true},
		{[]string{"10000000000"}, 0, false},
		{[]string{"042"}, 0, false},
		{[]string{"-1"}, 0, false},
		{[]string{"+1"}, 0, false},
		{[]string{"1e3"}, 0, false},
		{[]string{""}, 0, false},
		{[]string{"1", "1"}, 0, false},
		{nil, 0, false},
	} {
		got, ok := parseStrictContentLength(tc.vals)
		if got != tc.want || ok != tc.ok {
			t.Fatalf("parseStrictContentLength(%q) = %d,%v; want %d,%v", tc.vals, got, ok, tc.want, tc.ok)
		}
	}
}

func TestWriteMidStreamSSEError(t *testing.T) {
	rec := httptest.NewRecorder()
	writeMidStreamSSEError(rec, http.NewResponseController(rec), "response_failed", "check_result", "req_1", "up_1")
	if got := rec.Body.String(); got != `event: error`+"\n"+`data: {"error":{"action":"check_result","code":"response_failed","request_id":"req_1","upstream_request_id":"up_1"},"type":"error"}`+"\n\n" {
		t.Fatalf("unexpected error frame: %q", got)
	}
	if !rec.Flushed {
		t.Fatal("the error frame must be flushed")
	}

	rec = httptest.NewRecorder()
	writeMidStreamSSEError(rec, http.NewResponseController(rec), "response_incomplete", "retry_later", "req_2", "")
	if got := rec.Body.String(); got != `event: response.incomplete`+"\n"+`data: {"response":{"error":{"action":"retry_later","code":"response_incomplete","request_id":"req_2"},"status":"incomplete"},"type":"response.incomplete"}`+"\n\n" {
		t.Fatalf("unexpected incomplete frame: %q", got)
	}
}

func TestSIWCPayloadClientToolSearch(t *testing.T) {
	toolSearch := `{"type":"tool_search","execution":"client","description":"Search deferred tools.","parameters":{"type":"object","properties":{"query":{"type":"string"}}}}`
	out := mustAcceptSIWC(t, "tool_search history", []byte(`{"model":"gpt-5","tools":[`+toolSearch+`],"input":[
		{"role":"user","content":"use the calendar"},
		{"type":"tool_search_call","call_id":"ts_1","execution":"client","arguments":{"query":"calendar"},"id":"tsc_1","status":"completed"},
		{"type":"tool_search_output","call_id":"ts_1","execution":"client","tools":[{"type":"function","name":"calendar_list"},{"type":"namespace","name":"mcp","tools":[{"type":"function","name":"read"}]}]},
		{"type":"tool_search_call","call_id":"ts_2","arguments":{}}]}`))
	input := out["input"].([]any)
	if jsonOf(t, out["tools"]) != `[{"description":"Search deferred tools.","execution":"client","parameters":{"properties":{"query":{"type":"string"}},"type":"object"},"type":"tool_search"}]` ||
		input[2].(map[string]any)["tools"].([]any)[1].(map[string]any)["type"] != "namespace" {
		t.Fatalf("unexpected tool_search output: %s", jsonOf(t, out))
	}

	for name, body := range map[string]string{
		"server execution":        `"tools":[{"type":"tool_search","execution":"server"}]`,
		"missing execution":       `"tools":[{"type":"tool_search"}]`,
		"tool extra key":          `"tools":[{"type":"tool_search","execution":"client","max_results":5}]`,
		"parameters not object":   `"tools":[{"type":"tool_search","execution":"client","parameters":"q"}]`,
		"inside namespace":        `"tools":[{"type":"namespace","name":"n","tools":[{"type":"tool_search","execution":"client"}]}]`,
		"inside additional_tools": `"input":[{"type":"additional_tools","tools":[{"type":"tool_search","execution":"client"}]}]`,
		"call server execution":   `"input":[{"type":"tool_search_call","call_id":"c","execution":"server","arguments":{}}]`,
		"call arguments string":   `"input":[{"type":"tool_search_call","call_id":"c","arguments":"calendar"}]`,
		"call without call_id":    `"input":[{"type":"tool_search_call","arguments":{}}]`,
		"call extra key":          `"input":[{"type":"tool_search_call","call_id":"c","arguments":{},"name":"x"}]`,
		"output tools not array":  `"input":[{"type":"tool_search_output","call_id":"c","tools":{}}]`,
		"output nested search":    `"input":[{"type":"tool_search_output","call_id":"c","tools":[{"type":"tool_search","execution":"client"}]}]`,
		"output web search":       `"input":[{"type":"tool_search_output","call_id":"c","tools":[{"type":"web_search"}]}]`,
		"output invalid tool":     `"input":[{"type":"tool_search_output","call_id":"c","tools":[{"type":"function","name":"bad name"}]}]`,
		"output with arguments":   `"input":[{"type":"tool_search_output","call_id":"c","tools":[],"arguments":{}}]`,
	} {
		raw := `{"model":"gpt-5",` + body
		if !strings.Contains(body, `"input"`) {
			raw += `,"input":[{"role":"user","content":"hi"}]`
		}
		mustRejectSIWC(t, name, []byte(raw+`}`))
	}
}
