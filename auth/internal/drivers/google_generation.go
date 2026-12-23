package drivers

import (
	"net/url"
	"strings"
)

func googleModelAction(path string) (string, string, bool) {
	rest, ok := strings.CutPrefix(path, "/models/")
	if !ok {
		return "", "", false
	}
	model, action, found := strings.Cut(rest, ":")
	return model, action, found && isValidModelSegment(model)
}

// The gateway provides a bare model and action only. The driver owns the
// publisher prefix and query string, including the streaming transport.
func googleGenerationURL(origin *url.URL, prefix, path string) (*url.URL, bool) {
	model, action, valid := googleModelAction(path)
	if !valid || (action != "generateContent" && action != "streamGenerateContent") {
		return nil, false
	}
	target := buildTargetURL(origin, prefix+"/models/"+model+":"+action)
	if action == "streamGenerateContent" {
		target.RawQuery = "alt=sse"
	}
	return target, true
}
