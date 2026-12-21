package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type blockedTransport struct{ requests atomic.Int32 }

func (b *blockedTransport) RoundTrip(*http.Request) (*http.Response, error) {
	b.requests.Add(1)
	return nil, errors.New("unexpected HTTP request")
}

func TestUnconfiguredCLIStaysOffline(t *testing.T) {
	t.Setenv("HUB_URL", "")
	t.Setenv("HUB_RELEASE_URL", "")
	t.Setenv("HUB_AUTO_UPDATE", "")
	blocked := &blockedTransport{}
	previous := http.DefaultTransport
	http.DefaultTransport = blocked
	t.Cleanup(func() { http.DefaultTransport = previous })
	var stderr bytes.Buffer
	c := &cli{configDir: t.TempDir(), stdout: io.Discard, stderr: &stderr, terminal: true, stderrTerminal: true}
	if ch := c.startUpdateCheck(t.Context()); ch != nil {
		<-ch
		t.Error("started update check without a release publisher")
	}
	for _, args := range [][]string{{"login"}, {"login", "--device"}, {"login", "--token"}} {
		stderr.Reset()
		if code := c.run(args); code != 2 || !strings.Contains(stderr.String(), "nhub login --url http://hub.localhost:8080") ||
			!strings.Contains(stderr.String(), "HUB_URL") {
			t.Errorf("%v: exit %d, stderr %q", args, code, stderr.String())
		}
	}
	stderr.Reset()
	if code := c.run([]string{"self-update"}); code != 2 ||
		!strings.Contains(stderr.String(), "https://github.com/nutrient-io/nudocs-hub/releases") ||
		!strings.Contains(stderr.String(), "HUB_RELEASE_URL") {
		t.Errorf("self-update: exit %d, stderr %q", code, stderr.String())
	}
	if n := blocked.requests.Load(); n != 0 {
		t.Errorf("expected no requests, got %d", n)
	}
	if files, err := os.ReadDir(c.configDir); err != nil || len(files) != 0 {
		t.Errorf("expected unchanged config directory, got %v, err %v", files, err)
	}
}

func TestUpdateMessageAlias(t *testing.T) {
	const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	file := filepath.Join(t.TempDir(), "report.html")
	if err := os.WriteFile(file, []byte("report"), 0600); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/cli/items/"+id+"/versions" || r.FormValue("message") != "fixed totals" {
			t.Error("expected update with message")
		}
		_, _ = io.WriteString(w, `{"version":{"number":2},"url":"https://hub.example.com/i/report"}`)
	}))
	defer server.Close()
	c, stdout, stderr := testCLI(t, server.URL)
	if code := c.run([]string{"update", id, file, "-m", "fixed totals"}); code != 0 || stdout.String() != "https://hub.example.com/i/report\n" {
		t.Fatalf("exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
}

func TestWhoami(t *testing.T) {
	t.Setenv("HUB_URL", "")
	for _, tt := range []struct {
		name       string
		args       []string
		status     int
		wantExit   int
		wantStderr string
	}{
		{name: "text", status: http.StatusOK},
		{name: "json", args: []string{"--json"}, status: http.StatusOK},
		{name: "logged out", wantExit: 1, wantStderr: "not logged in: run nhub login"},
		{name: "refused", status: http.StatusUnauthorized, wantExit: 1, wantStderr: "HTTP 401); run `nhub login --url "},
		{name: "extra argument", args: []string{"extra"}, wantExit: 2, wantStderr: "takes no positional arguments"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			const token = "oauth:test-token"
			stdout, stderr := new(bytes.Buffer), new(bytes.Buffer)
			c := &cli{stdout: stdout, stderr: stderr, configDir: t.TempDir()}
			var origin string
			if tt.status != 0 {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if r.Method != http.MethodGet || r.URL.Path != "/api/cli/me" || r.Header.Get("Authorization") != "Bearer "+token {
						t.Error("whoami must send an authenticated GET to /api/cli/me")
					}
					w.WriteHeader(tt.status)
					if tt.status == http.StatusUnauthorized {
						_, _ = io.WriteString(w, `{"error":{"code":"unauthorized","message":"refused oauth:test-token"}}`)
						return
					}
					_, _ = io.WriteString(w, `{"type":"agent","agent":{"name":"Hub CLI","kind":"cli"},"acts_for":{"email":"person@example.com"},"scopes":["read","comment"]}`)
				}))
				t.Cleanup(server.Close)
				origin = server.URL
				c, stdout, stderr = testCLI(t, origin)
			}
			if code := c.run(append([]string{"whoami"}, tt.args...)); code != tt.wantExit {
				t.Fatalf("exit %d, want %d, stdout %q, stderr %q", code, tt.wantExit, stdout, stderr)
			}
			if tt.wantExit != 0 {
				if stdout.Len() != 0 || !strings.Contains(stderr.String(), tt.wantStderr) || strings.Contains(stderr.String(), token) {
					t.Fatalf("unexpected stdout %q or stderr %q", stdout, stderr)
				}
				return
			}
			if tt.name == "json" {
				var raw map[string]json.RawMessage
				if err := json.Unmarshal(stdout.Bytes(), &raw); err != nil ||
					!bytes.Contains(raw["agent"], []byte(`"kind": "cli"`)) ||
					!bytes.Contains(raw["acts_for"], []byte(`"person@example.com"`)) {
					t.Fatalf("unexpected identity JSON %q", stdout)
				}
			} else if want := "Logged in to " + origin + " as agent \"Hub CLI\" acting for person@example.com (scopes: read, comment)\n"; stdout.String() != want {
				t.Fatalf("stdout %q, want %q", stdout, want)
			}
		})
	}
}

func TestBinaryRenditions(t *testing.T) {
	const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	content := []byte{0, 0xff, 0x7, 0}
	coverBytes := []byte{0x89, 0x50, 0x4e, 0x47}
	coverCurrentCalls := 0
	coverV1Calls := 0
	mdCurrentCalls := 0
	mdV1Calls := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/cli/items/" + id + "/versions/chosen/pdf":
			_, _ = w.Write(content)
		case "/api/cli/items/" + id + "/versions/current/cover":
			coverCurrentCalls++
			if coverCurrentCalls <= 2 {
				w.WriteHeader(http.StatusAccepted)
				_, _ = io.WriteString(w, `{"version_id":"v1","status":"pending","reason":"building","retry_after_seconds":1}`)
				return
			}
			// Simulate current advancing to v2; pinned retry must hit /versions/v1/cover instead.
			_, _ = w.Write([]byte("wrong-v2-cover"))
		case "/api/cli/items/" + id + "/versions/v1/cover":
			coverV1Calls++
			_, _ = w.Write(coverBytes)
		case "/api/cli/items/" + id + "/versions/current/markdown":
			mdCurrentCalls++
			if mdCurrentCalls == 1 {
				_, _ = io.WriteString(w, `{"rendition":{"version_id":"v1","status":"pending","markdown":null,"reason":"building","retry_after_seconds":1}}`)
				return
			}
			// Simulate current advancing to v2; pinned retry must hit /versions/v1/markdown instead.
			_, _ = io.WriteString(w, `{"rendition":{"version_id":"v2","status":"ready","markdown":"# Wrong V2"}}`)
		case "/api/cli/items/" + id + "/versions/v1/markdown":
			mdV1Calls++
			_, _ = io.WriteString(w, `{"rendition":{"version_id":"v1","status":"ready","markdown":"# Ready V1"}}`)
		default:
			t.Errorf("unexpected request %s", r.URL)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	origSleep := renditionSleep
	renditionSleep = func(time.Duration) {}
	defer func() { renditionSleep = origSleep }()

	c, stdout, stderr := testCLI(t, server.URL)
	if code := c.run([]string{"get", server.URL + "/i/" + id, "--pdf", "--version", "chosen", "-o", "-"}); code != 0 || !bytes.Equal(stdout.Bytes(), content) {
		t.Fatalf("PDF: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}

	// --no-wait exits 1 immediately on 202 pending without polling.
	stdout.Reset()
	stderr.Reset()
	if code := c.run([]string{"get", id, "--cover", "--no-wait"}); code != 1 || stdout.Len() != 0 || !strings.Contains(stderr.String(), "pending: building") {
		t.Fatalf("pending cover --no-wait: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	if coverCurrentCalls != 1 || coverV1Calls != 0 {
		t.Fatalf("expected 1 current cover request with --no-wait, got current=%d v1=%d", coverCurrentCalls, coverV1Calls)
	}

	// Default auto-wait polls past 202 pending and pins retries to the version_id from the pending response.
	stdout.Reset()
	stderr.Reset()
	if code := c.run([]string{"get", id, "--cover", "-o", "-"}); code != 0 || !bytes.Equal(stdout.Bytes(), coverBytes) {
		t.Fatalf("auto-wait cover: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	if coverV1Calls != 1 {
		t.Fatalf("expected cover retry to pin to v1, got v1 calls=%d", coverV1Calls)
	}
	if !strings.Contains(stderr.String(), "Waiting for cover rendition") {
		t.Fatalf("expected waiting notice on stderr, got %q", stderr.String())
	}

	// Markdown auto-waits past pending and pins retries even when --version current is passed explicitly.
	stdout.Reset()
	stderr.Reset()
	if code := c.run([]string{"get", id, "--markdown", "--version", "current"}); code != 0 || stdout.String() != "# Ready V1\n" {
		t.Fatalf("auto-wait markdown: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	if mdV1Calls != 1 || mdCurrentCalls != 1 {
		t.Fatalf("expected markdown retry to pin to v1, got current=%d v1=%d", mdCurrentCalls, mdV1Calls)
	}
	if !strings.Contains(stderr.String(), "Waiting for Markdown rendition") {
		t.Fatalf("expected markdown waiting notice on stderr, got %q", stderr.String())
	}
}

func TestRenditionWaitEnforcesDeadlineAndStreamsReadyBody(t *testing.T) {
	const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/cli/items/" + id + "/versions/current/pdf",
			"/api/cli/items/" + id + "/versions/current/markdown":
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/ready-body/pdf":
			w.Header().Set("Content-Type", "application/pdf")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			// Finish streaming body after the polling deadline; must NOT abort a ready download.
			time.Sleep(300 * time.Millisecond)
			_, _ = w.Write([]byte("%PDF-complete-body"))
		case "/api/cli/items/" + id + "/versions/ready-body/markdown":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Rendition-Status", "ready")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			time.Sleep(300 * time.Millisecond)
			_, _ = io.WriteString(w, `{"rendition":{"version_id":"ready-body","status":"ready","markdown":"# Complete"}}`)
		case "/api/cli/items/" + id + "/versions/legacy-ready/markdown":
			// Older Hub omits X-Rendition-Status; a slow, progressing ready stream past the
			// polling deadline must still complete cleanly with ample per-read margin.
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			chunks := []string{
				`{"rendition":`,
				`{"version_id":`,
				`"legacy-ready",`,
				`"status":"ready",`,
				`"markdown":"# Legacy `,
				`Complete"}}`,
			}
			for _, chunk := range chunks {
				_, _ = io.WriteString(w, chunk)
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				time.Sleep(50 * time.Millisecond)
			}
		case "/api/cli/items/" + id + "/versions/redirect-slow/pdf":
			time.Sleep(55 * time.Millisecond)
			http.Redirect(w, r, "/api/cli/items/"+id+"/versions/redirect-target/pdf", http.StatusTemporaryRedirect)
		case "/api/cli/items/" + id + "/versions/redirect-target/pdf":
			time.Sleep(55 * time.Millisecond)
			_, _ = w.Write([]byte("%PDF-too-late"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	origTimeout := renditionWaitTimeout
	origFloor := renditionPollFloor
	renditionWaitTimeout = 80 * time.Millisecond
	renditionPollFloor = 10 * time.Millisecond
	defer func() {
		renditionWaitTimeout = origTimeout
		renditionPollFloor = origFloor
	}()

	for _, flag := range []string{"--markdown", "--pdf"} {
		c, _, stderr := testCLI(t, server.URL)
		args := []string{"get", id, flag}
		if flag != "--markdown" {
			args = append(args, "-o", "-")
		}
		start := time.Now()
		code := c.run(args)
		elapsed := time.Since(start)
		if code != 1 {
			t.Fatalf("%s: expected exit 1 on stalled poll, got %d (stderr=%q)", flag, code, stderr.String())
		}
		if elapsed > time.Second {
			t.Fatalf("%s: stalled poll exceeded deadline (elapsed=%s)", flag, elapsed)
		}
	}

	// Ready responses whose headers arrive before the polling deadline must finish streaming their body.
	renditionWaitTimeout = 250 * time.Millisecond
	cPDF, stdoutPDF, stderrPDF := testCLI(t, server.URL)
	if code := cPDF.run([]string{"get", id, "--pdf", "--version", "ready-body", "-o", "-"}); code != 0 || stdoutPDF.String() != "%PDF-complete-body" {
		t.Fatalf("ready PDF stream past wait deadline failed: code=%d stdout=%q stderr=%q", code, stdoutPDF, stderrPDF)
	}
	cMD, stdoutMD, stderrMD := testCLI(t, server.URL)
	if code := cMD.run([]string{"get", id, "--markdown", "--version", "ready-body"}); code != 0 || stdoutMD.String() != "# Complete\n" {
		t.Fatalf("ready Markdown stream past wait deadline failed: code=%d stdout=%q stderr=%q", code, stdoutMD, stderrMD)
	}
	cLegacyMD, stdoutLegacyMD, stderrLegacyMD := testCLI(t, server.URL)
	if code := cLegacyMD.run([]string{"get", id, "--markdown", "--version", "legacy-ready"}); code != 0 || stdoutLegacyMD.String() != "# Legacy Complete\n" {
		t.Fatalf("legacy headerless ready Markdown stream failed: code=%d stdout=%q stderr=%q", code, stdoutLegacyMD, stderrLegacyMD)
	}

	// Same-origin redirects share one single absolute polling deadline (55ms + 55ms > 80ms must fail).
	renditionWaitTimeout = 80 * time.Millisecond
	cRedir, _, stderrRedir := testCLI(t, server.URL)
	if code := cRedir.run([]string{"get", id, "--pdf", "--version", "redirect-slow", "-o", "-"}); code != 1 {
		t.Fatalf("slow redirect exceeding shared deadline must fail: code=%d stderr=%q", code, stderrRedir)
	}

	// Edge cases:
	// 1. Stalled 202 pending body is bounded by the polling deadline.
	// 2. Truncated 202 body on current is NOT retried.
	// 3. Markdown --json preserves the last pending JSON envelope when a subsequent poll times out.
	var truncCalls atomic.Int32
	var mdTimeoutCalls atomic.Int32
	var legacyStallCalls atomic.Int32
	var legacyPartialCalls atomic.Int32
	var retryAfterCalls atomic.Int32
	var readyBrokenCalls atomic.Int32
	var stalled404Calls atomic.Int32
	var stalledFailedCalls atomic.Int32
	edgeServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/cli/items/" + id + "/versions/slow-202/pdf":
			w.WriteHeader(http.StatusAccepted)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/slow-503/pdf":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/slow-pending/markdown":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Rendition-Status", "pending")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/ready-stall/pdf":
			w.Header().Set("Content-Type", "application/pdf")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/ready-stall/markdown":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Rendition-Status", "ready")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/ready-large/pdf":
			w.Header().Set("Content-Type", "application/pdf")
			_, _ = w.Write(bytes.Repeat([]byte("P"), 256*1024))
		case "/api/cli/items/" + id + "/versions/current/cover":
			truncCalls.Add(1)
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"status":"pending"`)
		case "/api/cli/items/" + id + "/versions/current/markdown":
			mdTimeoutCalls.Add(1)
			_, _ = io.WriteString(w, `{"rendition":{"version_id":"v-pending","status":"pending","markdown":null,"reason":"building"}}`)
		case "/api/cli/items/" + id + "/versions/v-pending/markdown":
			mdTimeoutCalls.Add(1)
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/current/pdf":
			w.WriteHeader(http.StatusAccepted)
			_, _ = io.WriteString(w, `{"version_id":"v-pdf-pending","status":"pending","reason":"rendering"}`)
		case "/api/cli/items/" + id + "/versions/v-pdf-pending/pdf":
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/legacy-stall/markdown":
			// Older Hub returns headerless 200 pending once, then flushes headers and stalls on retry.
			if legacyStallCalls.Add(1) == 1 {
				_, _ = io.WriteString(w, `{"rendition":{"version_id":"legacy-stall-v1","status":"pending","markdown":null,"reason":"building"}}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/legacy-partial/markdown":
			// Older Hub returns headerless 200 pending once, then delivers partial Markdown JSON and stalls.
			if legacyPartialCalls.Add(1) == 1 {
				_, _ = io.WriteString(w, `{"rendition":{"version_id":"legacy-partial-v1","status":"pending","markdown":null,"reason":"building"}}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, `{"rendition":{"version_id":"legacy-partial-v1","status":"ready","markdown":"already rendered`)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/retry-after-30/markdown":
			retryAfterCalls.Add(1)
			w.Header().Set("Retry-After", "30")
			w.Header().Set("X-Rendition-Status", "pending")
			_, _ = io.WriteString(w, `{"rendition":{"version_id":"retry-30","status":"pending","markdown":null,"reason":"building","retry_after_seconds":1}}`)
		case "/api/cli/items/" + id + "/versions/ready-broken/markdown":
			if readyBrokenCalls.Add(1) == 1 {
				w.Header().Set("X-Rendition-Status", "pending")
				_, _ = io.WriteString(w, `{"rendition":{"version_id":"ready-broken","status":"pending","markdown":null,"reason":"building"}}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Rendition-Status", "ready")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			time.Sleep(220 * time.Millisecond)
			_, _ = io.WriteString(w, `{"rendition":{"truncated-json`)
		case "/api/cli/items/" + id + "/versions/stalled-404/markdown":
			if stalled404Calls.Add(1) == 1 {
				w.Header().Set("X-Rendition-Status", "pending")
				_, _ = io.WriteString(w, `{"rendition":{"version_id":"stalled-404","status":"pending","markdown":null,"reason":"building"}}`)
				return
			}
			w.WriteHeader(http.StatusNotFound)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		case "/api/cli/items/" + id + "/versions/stalled-failed/markdown":
			if stalledFailedCalls.Add(1) == 1 {
				w.Header().Set("X-Rendition-Status", "pending")
				_, _ = io.WriteString(w, `{"rendition":{"version_id":"stalled-failed","status":"pending","markdown":null,"reason":"building"}}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("X-Rendition-Status", "failed")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(2 * time.Second):
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer edgeServer.Close()

	origCap := renditionPollCap
	renditionPollCap = 10 * time.Millisecond
	defer func() { renditionPollCap = origCap }()

	cSlow202, _, stderrSlow202 := testCLI(t, edgeServer.URL)
	start := time.Now()
	if code := cSlow202.run([]string{"get", id, "--pdf", "--version", "slow-202", "-o", "-"}); code != 1 {
		t.Fatalf("slow 202 body: expected exit 1, got %d (stderr=%q)", code, stderrSlow202)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("slow 202 body exceeded polling deadline: %s", elapsed)
	}

	cSlow503, _, stderrSlow503 := testCLI(t, edgeServer.URL)
	start = time.Now()
	if code := cSlow503.run([]string{"get", id, "--pdf", "--version", "slow-503", "-o", "-"}); code != 1 {
		t.Fatalf("slow 503 body: expected exit 1, got %d (stderr=%q)", code, stderrSlow503)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("slow 503 body exceeded polling deadline: %s", elapsed)
	}

	cSlowPendingMD, _, stderrSlowPendingMD := testCLI(t, edgeServer.URL)
	start = time.Now()
	if code := cSlowPendingMD.run([]string{"get", id, "--markdown", "--version", "slow-pending"}); code != 1 {
		t.Fatalf("slow pending markdown body: expected exit 1, got %d (stderr=%q)", code, stderrSlowPendingMD)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("slow pending markdown body exceeded polling deadline: %s", elapsed)
	}

	// --no-wait suppresses retries only; stalled single-request pending bodies must still time out.
	for _, args := range [][]string{
		{"get", id, "--pdf", "--version", "slow-202", "--no-wait", "-o", "-"},
		{"get", id, "--markdown", "--version", "slow-pending", "--no-wait"},
	} {
		cNoWait, _, stderrNoWait := testCLI(t, edgeServer.URL)
		start = time.Now()
		if code := cNoWait.run(args); code != 1 {
			t.Fatalf("--no-wait %v: expected exit 1, got %d (stderr=%q)", args, code, stderrNoWait)
		}
		if elapsed := time.Since(start); elapsed > time.Second {
			t.Fatalf("--no-wait %v hung past request deadline: %s", args, elapsed)
		}
	}

	cTrunc, _, stderrTrunc := testCLI(t, edgeServer.URL)
	if code := cTrunc.run([]string{"get", id, "--cover", "-o", "-"}); code != 1 || truncCalls.Load() != 1 {
		t.Fatalf("truncated 202 on current: code=%d calls=%d stderr=%q", code, truncCalls.Load(), stderrTrunc)
	}

	// Two-step pending→retry cases synchronize deadline expiration on renditionSleep so the first
	// pending response is always recorded regardless of machine load, then the retry gets 50ms.
	origClockNow := clockNow
	origSleep := renditionSleep
	var clockOffset atomic.Int64
	clockNow = func() time.Time { return time.Now().Add(time.Duration(clockOffset.Load())) }
	renditionWaitTimeout = 5 * time.Second
	renditionSleep = func(time.Duration) {
		clockOffset.Add(int64(renditionWaitTimeout - 150*time.Millisecond))
	}
	defer func() {
		clockNow = origClockNow
		renditionSleep = origSleep
	}()

	cMDTimeout, stdoutMDTimeout, stderrMDTimeout := testCLI(t, edgeServer.URL)
	if code := cMDTimeout.run([]string{"get", id, "--markdown", "--json"}); code != 1 ||
		!strings.Contains(stdoutMDTimeout.String(), `"version_id": "v-pending"`) ||
		!strings.Contains(stdoutMDTimeout.String(), `"status": "pending"`) {
		t.Fatalf("markdown --json timeout lost last pending envelope: code=%d stdout=%q stderr=%q", code, stdoutMDTimeout, stderrMDTimeout)
	}
	if mdTimeoutCalls.Load() != 2 {
		t.Fatalf("expected 2 markdown calls before timeout, got %d", mdTimeoutCalls.Load())
	}

	// PDF/cover poll timeout after 202 pending preserves the last pending status instead of a bare header timeout.
	cPDFTimeout, _, stderrPDFTimeout := testCLI(t, edgeServer.URL)
	if code := cPDFTimeout.run([]string{"get", id, "--pdf", "-o", "-"}); code != 1 ||
		!strings.Contains(stderrPDFTimeout.String(), "pending: rendering") {
		t.Fatalf("pdf poll timeout lost last pending status: code=%d stderr=%q", code, stderrPDFTimeout)
	}

	// Older Hub without X-Rendition-Status: first response pending, pinned retry flushes headers then stalls.
	cLegacyStall, stdoutLegacyStall, stderrLegacyStall := testCLI(t, edgeServer.URL)
	start = time.Now()
	if code := cLegacyStall.run([]string{"get", id, "--markdown", "--version", "legacy-stall", "--json"}); code != 1 ||
		!strings.Contains(stdoutLegacyStall.String(), `"version_id": "legacy-stall-v1"`) {
		t.Fatalf("legacy stalled retry should return last pending JSON: code=%d stdout=%q stderr=%q", code, stdoutLegacyStall, stderrLegacyStall)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("legacy stalled markdown retry hung past inactivity timeout: %s", elapsed)
	}

	// Older Hub without X-Rendition-Status: once a retry delivers partial body bytes and stalls,
	// report the incomplete transfer instead of replaying the prior pending JSON.
	origPartialIdle := renditionBodyIdleTimeout
	renditionBodyIdleTimeout = 80 * time.Millisecond
	cLegacyPartial, stdoutLegacyPartial, stderrLegacyPartial := testCLI(t, edgeServer.URL)
	if code := cLegacyPartial.run([]string{"get", id, "--markdown", "--version", "legacy-partial", "--json"}); code != 1 ||
		stdoutLegacyPartial.Len() != 0 || strings.Contains(stdoutLegacyPartial.String(), `"status": "pending"`) {
		t.Fatalf("legacy partial stalled transfer must not replay pending JSON: code=%d stdout=%q stderr=%q", code, stdoutLegacyPartial, stderrLegacyPartial)
	}
	renditionBodyIdleTimeout = origPartialIdle

	// Explicit Retry-After: 30 exceeds remaining wait budget: return pending without polling again.
	cRetry30, stdoutRetry30, stderrRetry30 := testCLI(t, edgeServer.URL)
	if code := cRetry30.run([]string{"get", id, "--markdown", "--version", "retry-after-30", "--json"}); code != 1 ||
		retryAfterCalls.Load() != 1 || !strings.Contains(stdoutRetry30.String(), `"version_id": "retry-30"`) {
		t.Fatalf("Retry-After 30 should not poll early: code=%d calls=%d stdout=%q stderr=%q", code, retryAfterCalls.Load(), stdoutRetry30, stderrRetry30)
	}

	// Failed ready stream after prior pending poll must report the transfer error, not stale pending JSON.
	cReadyBroken, stdoutReadyBroken, stderrReadyBroken := testCLI(t, edgeServer.URL)
	if code := cReadyBroken.run([]string{"get", id, "--markdown", "--version", "ready-broken", "--json"}); code != 1 ||
		strings.Contains(stdoutReadyBroken.String(), `"status": "pending"`) {
		t.Fatalf("broken ready stream must not emit stale pending JSON: code=%d stdout=%q stderr=%q", code, stdoutReadyBroken, stderrReadyBroken)
	}

	// Terminal HTTP 404 after a prior pending poll must report 404 even if its body stalls past deadline.
	cStalled404, stdoutStalled404, stderrStalled404 := testCLI(t, edgeServer.URL)
	if code := cStalled404.run([]string{"get", id, "--markdown", "--version", "stalled-404", "--json"}); code != 1 ||
		stdoutStalled404.Len() != 0 || !strings.Contains(stderrStalled404.String(), "HTTP 404") {
		t.Fatalf("stalled 404 after pending must preserve HTTP 404: code=%d stdout=%q stderr=%q", code, stdoutStalled404, stderrStalled404)
	}

	// Terminal X-Rendition-Status: failed after pending must report failed, not stale pending JSON.
	cStalledFailed, stdoutStalledFailed, stderrStalledFailed := testCLI(t, edgeServer.URL)
	if code := cStalledFailed.run([]string{"get", id, "--markdown", "--version", "stalled-failed", "--json"}); code != 1 ||
		stdoutStalledFailed.Len() != 0 || !strings.Contains(stderrStalledFailed.String(), "(failed)") {
		t.Fatalf("stalled failed after pending must report failed: code=%d stdout=%q stderr=%q", code, stdoutStalledFailed, stderrStalledFailed)
	}
	clockNow = origClockNow
	renditionSleep = origSleep
	renditionWaitTimeout = 80 * time.Millisecond

	// Stalled ready responses (200 OK / X-Rendition-Status: ready) are bounded by the body inactivity timeout.
	origIdle := renditionBodyIdleTimeout
	renditionBodyIdleTimeout = 60 * time.Millisecond
	defer func() { renditionBodyIdleTimeout = origIdle }()
	for _, flag := range []string{"--pdf", "--markdown"} {
		cReadyStall, _, stderrReadyStall := testCLI(t, edgeServer.URL)
		args := []string{"get", id, flag, "--version", "ready-stall"}
		if flag == "--pdf" {
			args = append(args, "-o", "-")
		}
		start = time.Now()
		if code := cReadyStall.run(args); code != 1 {
			t.Fatalf("%s stalled ready body: expected exit 1, got %d (stderr=%q)", flag, code, stderrReadyStall)
		}
		if elapsed := time.Since(start); elapsed > time.Second {
			t.Fatalf("%s stalled ready body hung past inactivity timeout: %s", flag, elapsed)
		}
	}
	// Give the initial HTTP exchange scheduling room under parallel load.
	// The first stdout write still outlasts both budgets. Neither timeout
	// should count that downstream delay as stalled network input.
	renditionWaitTimeout = time.Second
	renditionBodyIdleTimeout = 250 * time.Millisecond
	cSlowOut, _, stderrSlowOut := testCLI(t, edgeServer.URL)
	slowOut := &slowStdoutWriter{delay: renditionWaitTimeout + 150*time.Millisecond}
	cSlowOut.stdout = slowOut
	if code := cSlowOut.run([]string{"get", id, "--pdf", "--version", "ready-large", "-o", "-"}); code != 0 {
		t.Fatalf("slow stdout writer should succeed, got exit %d (stderr=%q)", code, stderrSlowOut)
	}
	if slowOut.buf.Len() != 256*1024 {
		t.Fatalf("slow stdout writer truncated output: got %d bytes, want %d", slowOut.buf.Len(), 256*1024)
	}
	renditionBodyIdleTimeout = origIdle

	// Transport failure before polling deadline must report connection error, not deadline expiry.
	closedServer := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	closedURL := closedServer.URL
	closedServer.Close()
	cClosed, _, stderrClosed := testCLI(t, closedURL)
	if code := cClosed.run([]string{"get", id, "--markdown"}); code != 1 ||
		!strings.Contains(stderrClosed.String(), "could not reach") ||
		strings.Contains(stderrClosed.String(), "within polling deadline") {
		t.Fatalf("expected transport error on refused connection, got code=%d stderr=%q", code, stderrClosed)
	}
}

func TestAuthCannotRedirectToAnotherOrigin(t *testing.T) {
	destination := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("followed the cross-origin redirect")
	}))
	defer destination.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/cli/items" || r.Header.Get("Authorization") != "Bearer oauth:test-token" {
			t.Error("missing auth on the original request")
		}
		http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	c, _, stderr := testCLI(t, server.URL)
	if code := c.run([]string{"list"}); code != 1 || !strings.Contains(stderr.String(), "HTTP 307") {
		t.Fatalf("redirect: exit %d, stderr %q", code, stderr)
	}
}

func TestRenameCommand(t *testing.T) {
	var seenMethod, seenPath string
	var seenBody map[string]string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenMethod = r.Method
		seenPath = r.URL.Path
		seenBody = nil
		if err := json.NewDecoder(r.Body).Decode(&seenBody); err != nil {
			t.Errorf("decode body: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		if strings.TrimSpace(seenBody["title"]) == "" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":{"code":"invalid","message":"title must be 1 to 200 characters"}}`)
			return
		}
		_, _ = io.WriteString(w, `{"item":{"id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","title":"Q4 Roadmap","kind":"html","url":"https://hub.example/i/01ARZ3NDEKTSV4RRFFQ69G5FAV","role":"owner","data_class":"working","current_version_id":"01ARZ3NDEKTSV4RRFFQ69G5FAW","link":{"mode":"restricted","role":""}},"url":"https://hub.example/i/01ARZ3NDEKTSV4RRFFQ69G5FAV"}`)
	}))
	defer server.Close()
	c, stdout, stderr := testCLI(t, server.URL)

	// Text output prints the item URL to stdout and confirmation to stderr.
	if code := c.run([]string{"rename", "https://hub.example/i/01ARZ3NDEKTSV4RRFFQ69G5FAV", "Q4 Roadmap"}); code != 0 {
		t.Fatalf("rename: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	if seenMethod != "PATCH" || seenPath != "/api/cli/items/01ARZ3NDEKTSV4RRFFQ69G5FAV" || seenBody["title"] != "Q4 Roadmap" {
		t.Fatalf("unexpected request: %s %s %#v", seenMethod, seenPath, seenBody)
	}
	if stdout.String() != "https://hub.example/i/01ARZ3NDEKTSV4RRFFQ69G5FAV\n" {
		t.Fatalf("expected URL on stdout, got %q", stdout.String())
	}
	if !strings.Contains(stderr.String(), `Renamed 01ARZ3NDEKTSV4RRFFQ69G5FAV to "Q4 Roadmap"`) {
		t.Fatalf("expected confirmation on stderr, got %q", stderr.String())
	}

	// --json returns the hub JSON payload verbatim.
	stdout.Reset()
	stderr.Reset()
	if code := c.run([]string{"rename", "01ARZ3NDEKTSV4RRFFQ69G5FAV", "Q4 Roadmap", "--json"}); code != 0 {
		t.Fatalf("rename --json: exit %d, stdout %q, stderr %q", code, stdout, stderr)
	}
	var parsed struct {
		Item item   `json:"item"`
		URL  string `json:"url"`
	}
	if err := json.Unmarshal(stdout.Bytes(), &parsed); err != nil || parsed.Item.Title != "Q4 Roadmap" || parsed.URL != "https://hub.example/i/01ARZ3NDEKTSV4RRFFQ69G5FAV" {
		t.Fatalf("unexpected --json output: %q (%v)", stdout.String(), err)
	}

	// Usage error when title or item is missing or invalid.
	stdout.Reset()
	stderr.Reset()
	if code := c.run([]string{"rename", "01ARZ3NDEKTSV4RRFFQ69G5FAV"}); code != 2 {
		t.Fatalf("rename missing title: want exit 2, got %d (stderr %q)", code, stderr)
	}
	stdout.Reset()
	stderr.Reset()
	if code := c.run([]string{"rename", "not-an-id", "Title"}); code != 2 {
		t.Fatalf("rename bad id: want exit 2, got %d (stderr %q)", code, stderr)
	}

	// Server 400 surfaces with exit code 1.
	stdout.Reset()
	stderr.Reset()
	if code := c.run([]string{"rename", "01ARZ3NDEKTSV4RRFFQ69G5FAV", "   "}); code != 1 || !strings.Contains(stderr.String(), "HTTP 400") {
		t.Fatalf("rename empty title: want exit 1 / HTTP 400, got %d (stderr %q)", code, stderr)
	}

	// End-of-options marker `--` lets titles like `--help` and `-h` pass through to PATCH.
	for _, title := range []string{"--help", "-h"} {
		stdout.Reset()
		stderr.Reset()
		seenBody = nil
		if code := c.run([]string{"rename", "01ARZ3NDEKTSV4RRFFQ69G5FAV", "--", title}); code != 0 {
			t.Fatalf("rename -- %s: exit %d, stdout %q, stderr %q", title, code, stdout, stderr)
		}
		if seenBody["title"] != title {
			t.Fatalf("rename -- %s: expected body title %q, got %#v", title, title, seenBody)
		}
	}
}
func testCLI(t *testing.T, origin string) (*cli, *bytes.Buffer, *bytes.Buffer) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr, configDir: t.TempDir()}
	if _, err := c.writeConfig(config{
		URL:   origin,
		Token: "oauth:test-token",
		OAuth: &oauthSession{
			ClientID:  "test-client",
			ExpiresAt: time.Now().Add(time.Hour),
		},
	}); err != nil {
		t.Fatal(err)
	}
	return c, &stdout, &stderr
}

type slowStdoutWriter struct {
	delay   time.Duration
	delayed bool
	buf     bytes.Buffer
}

func (w *slowStdoutWriter) Write(p []byte) (int, error) {
	if !w.delayed {
		w.delayed = true
		time.Sleep(w.delay)
	}
	return w.buf.Write(p)
}
