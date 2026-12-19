package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestNamedLocalhostNeverUsesDefaultProxyOrResolver(t *testing.T) {
	old := http.DefaultTransport
	proxy := &blockedTransport{}
	http.DefaultTransport = proxy
	t.Cleanup(func() { http.DefaultTransport = old })
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.Host, "my.hub.localhost:") {
			t.Error("lost original Host")
		}
		fmt.Fprint(w, `{"ok":true}`)
	}))
	defer srv.Close()
	origin := strings.Replace(srv.URL, "127.0.0.1", "my.hub.localhost", 1)
	res, err := send(config{URL: origin}, "GET", "/api/me", payload{}, time.Second)
	if err != nil {
		t.Error(err)
	} else {
		res.Body.Close()
	}
	var body struct{ OK bool }
	if err := devicePostJSON(t.Context(), origin+"/device", map[string]string{}, &body); err != nil || !body.OK {
		t.Errorf("device POST failed: %v", err)
	}
	if proxy.requests.Load() != 0 {
		t.Fatal("local request escaped to remote transport")
	}
	for _, remote := range []string{"https://hub.example.com", "https://hub.localhost.example.com", "https://hub.localhost"} {
		if _, err := send(config{URL: remote}, "GET", "/api/me", payload{}, time.Second); err == nil {
			t.Fatal("expected blocked remote")
		}
	}
	if proxy.requests.Load() != 3 {
		t.Error("HTTPS transport changed")
	}
}
