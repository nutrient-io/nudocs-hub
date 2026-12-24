package main

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestVercelRemovalWaitsForRoutes(t *testing.T) {
	old := flyHTTP
	defer func() { flyHTTP = old }()
	synctest.Test(t, func(t *testing.T) {
		n := 0
		flyHTTP = &http.Client{Transport: rendererTransport(func(r *http.Request) (*http.Response, error) {
			n++
			code := 404
			if n == 1 {
				code = 200
			}
			return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(""))}, nil
		})}
		if verifyRetiredHTTP(t.Context(), "https://example.test", "https://frames.test") != nil || n != 4 {
			t.Fatal("retirement did not require all endpoints to close after a stale response")
		}
		n = 0
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		if verifyRetiredHTTP(ctx, "https://example.test", "https://frames.test") == nil {
			t.Fatal("accepted an active endpoint")
		}
	})
}
