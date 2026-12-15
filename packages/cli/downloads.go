package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	renditionWaitTimeout     = 60 * time.Second
	renditionBodyIdleTimeout = 10 * time.Second
	renditionPollFloor       = 500 * time.Millisecond
	renditionPollCap         = 5 * time.Second
	renditionSleep           = time.Sleep
)

// idleTimeoutBody closes the underlying reader if a single Read waits longer than timeout for
// bytes from the server. The timer is only armed while blocked in Read so slow downstream writers
// (such as a paused stdout pipe) do not abort a healthy HTTP response.
type idleTimeoutBody struct {
	rc             io.ReadCloser
	initialTimeout time.Duration
	timeout        time.Duration
	mu             sync.Mutex
	timer          *time.Timer
	started        bool
	inRead         bool
	gen            uint64
	gotBytes       atomic.Bool
	timedOut       atomic.Bool
	closed         bool
}

func newIdleTimeoutBody(rc io.ReadCloser, initialTimeout, idleTimeout time.Duration) *idleTimeoutBody {
	return &idleTimeoutBody{
		rc:             rc,
		initialTimeout: initialTimeout,
		timeout:        idleTimeout,
	}
}

func (b *idleTimeoutBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return b.rc.Read(p)
	}
	wait := b.timeout
	if !b.started {
		wait = b.initialTimeout
		b.started = true
	}
	b.inRead = true
	b.gen++
	gen := b.gen
	b.timer = time.AfterFunc(wait, func() {
		b.mu.Lock()
		fire := !b.closed && b.inRead && b.gen == gen
		b.mu.Unlock()
		if fire {
			b.timedOut.Store(true)
			_ = b.rc.Close()
		}
	})
	b.mu.Unlock()

	n, err := b.rc.Read(p)
	if n > 0 {
		b.gotBytes.Store(true)
	}

	b.mu.Lock()
	b.inRead = false
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	b.mu.Unlock()
	return n, err
}

func (b *idleTimeoutBody) Close() error {
	b.mu.Lock()
	b.closed = true
	b.inRead = false
	if b.timer != nil {
		b.timer.Stop()
		b.timer = nil
	}
	b.mu.Unlock()
	return b.rc.Close()
}

func renditionPollDelay(retryHeader string, retrySeconds int, retryISO string) time.Duration {
	delay := time.Second
	explicit := false
	if retryHeader != "" {
		if secs, err := strconv.Atoi(strings.TrimSpace(retryHeader)); err == nil && secs > 0 {
			delay = time.Duration(secs) * time.Second
			explicit = true
		} else if when, err := http.ParseTime(retryHeader); err == nil {
			if d := time.Until(when); d > 0 {
				delay = d
				explicit = true
			}
		}
	}
	if !explicit && retrySeconds > 0 {
		delay = time.Duration(retrySeconds) * time.Second
		explicit = true
	}
	if !explicit && retryISO != "" {
		if when, err := time.Parse(time.RFC3339, retryISO); err == nil {
			if d := time.Until(when); d > 0 {
				delay = d
				explicit = true
			}
		}
	}
	if delay < renditionPollFloor {
		delay = renditionPollFloor
	}
	// Cap only the client's default delay; honor explicit server minimums (and skip polling if
	// the server's requested interval exceeds the remaining wait budget).
	if !explicit && delay > renditionPollCap {
		delay = renditionPollCap
	}
	return delay
}

func (c *cli) getMarkdown(id string, o options) error {
	versionSeg := o.fallback("version", "current")
	noWait := o.has("no-wait")
	deadline := clockNow().Add(renditionWaitTimeout)
	announced := false
	type pendingMarkdown struct {
		raw       []byte
		versionID string
		status    string
		reason    string
	}
	var lastPending *pendingMarkdown
	finishPending := func(p *pendingMarkdown) error {
		if o.has("json") {
			c.printJSON(p.raw)
			return fmt.Errorf("no Markdown for version %s (%s)", p.versionID, p.status)
		}
		reason := ""
		if p.reason != "" {
			reason = ": " + p.reason
		}
		return fmt.Errorf("the Markdown of version %s is still being built%s", p.versionID, reason)
	}
	for {
		if timeUntil(deadline) <= 0 {
			if lastPending != nil {
				return finishPending(lastPending)
			}
			return fmt.Errorf("the Markdown of version %s is still being built", versionSeg)
		}
		reqPath := itemPath(id) + "/versions/" + segment(versionSeg) + "/markdown"
		httpRes, err := c.requestHeaderTimeout("GET", reqPath, payload{}, deadline)
		if err != nil {
			if !noWait && lastPending != nil && errors.Is(err, errPollDeadline) {
				return finishPending(lastPending)
			}
			return err
		}
		retryHeader := httpRes.Header.Get("Retry-After")
		statusHdr := httpRes.Header.Get("X-Rendition-Status")
		var bodyTimer *time.Timer
		var bodyTimedOut atomic.Bool
		var idleBody *idleTimeoutBody
		// Bound reading non-ready Markdown bodies by the request/polling deadline, allow explicit
		// ready responses to stream freely under an inactivity timeout, and apply an inactivity
		// timeout to headerless 200 OK bodies from older Hubs so progressing streams complete
		// while stalled responses cannot hang (including with --no-wait).
		if statusHdr == "ready" {
			// Allow slow, progressing ready responses to stream past the polling deadline while
			// preventing an infinite hang if the connection stalls mid-body.
			httpRes.Body = newIdleTimeoutBody(httpRes.Body, renditionBodyIdleTimeout, renditionBodyIdleTimeout)
		} else {
			remaining := timeUntil(deadline)
			if remaining <= 0 {
				_ = httpRes.Body.Close()
				if lastPending != nil && (statusHdr == "" || statusHdr == "pending") {
					return finishPending(lastPending)
				}
				if statusHdr != "" && statusHdr != "pending" {
					return fmt.Errorf("no Markdown for version %s (%s): incomplete response", versionSeg, statusHdr)
				}
				return fmt.Errorf("the Markdown of version %s is still being built", versionSeg)
			}
			if statusHdr != "" {
				bodyTimer = time.AfterFunc(remaining, func() {
					bodyTimedOut.Store(true)
					_ = httpRes.Body.Close()
				})
			} else {
				idle := min(renditionBodyIdleTimeout, renditionWaitTimeout)
				initial := min(idle, remaining)
				idleBody = newIdleTimeoutBody(httpRes.Body, initial, idle)
				httpRes.Body = idleBody
			}
		}
		res, err := readJSON[struct {
			Rendition struct {
				VersionID         string  `json:"version_id"`
				Status            string  `json:"status"`
				Markdown          *string `json:"markdown"`
				Reason            string  `json:"reason"`
				RetryAfterSeconds int     `json:"retry_after_seconds"`
				RetryAfter        string  `json:"retry_after"`
				ProducerTruncated bool    `json:"producer_truncated"`
				Truncated         bool    `json:"truncated"`
				MaxBytes          int64   `json:"max_bytes"`
				Size              int64   `json:"size"`
			} `json:"rendition"`
		}](httpRes)
		if bodyTimer != nil {
			bodyTimer.Stop()
		}
		if err != nil {
			timedOut := bodyTimedOut.Load() || (idleBody != nil && idleBody.timedOut.Load())
			if timedOut {
				if statusHdr != "" && statusHdr != "ready" && statusHdr != "pending" {
					return fmt.Errorf("no Markdown for version %s (%s): incomplete response", versionSeg, statusHdr)
				}
				if lastPending != nil && (statusHdr == "pending" || (statusHdr == "" && (idleBody == nil || !idleBody.gotBytes.Load()))) {
					return finishPending(lastPending)
				}
				if statusHdr == "pending" {
					return fmt.Errorf("the Markdown of version %s is still being built", versionSeg)
				}
			}
			return err
		}
		r := res.value.Rendition
		ready := r.Status == "ready" && r.Markdown != nil
		if r.Status == "pending" && !noWait {
			lastPending = &pendingMarkdown{
				raw:       res.raw,
				versionID: r.VersionID,
				status:    r.Status,
				reason:    r.Reason,
			}
			if versionSeg == "current" && r.VersionID != "" {
				versionSeg = r.VersionID
			}
			remaining := timeUntil(deadline)
			delay := renditionPollDelay(retryHeader, r.RetryAfterSeconds, r.RetryAfter)
			if remaining > delay {
				if !announced && !o.has("json") {
					c.note("Waiting for Markdown rendition of version %s…\n", r.VersionID)
					announced = true
				}
				renditionSleep(delay)
				continue
			}
		}
		if o.has("json") {
			c.printJSON(res.raw)
			if !ready {
				return fmt.Errorf("no Markdown for version %s (%s)", r.VersionID, r.Status)
			}
			return nil
		}
		if ready {
			text := c.clean(*r.Markdown)
			if !strings.HasSuffix(text, "\n") {
				text += "\n"
			}
			c.out("%s", text)
			if r.ProducerTruncated {
				c.note("The producer cut this Markdown at its own size limit; nhub download has the original.\n")
			} else if r.Truncated {
				c.note("The Markdown was cut at %d of its %d bytes; nhub download has the original.\n", r.MaxBytes, r.Size)
			}
			return nil
		}
		reason := ""
		if r.Reason != "" {
			reason = ": " + r.Reason
		}
		if r.Status == "pending" {
			return fmt.Errorf("the Markdown of version %s is still being built%s", r.VersionID, reason)
		}
		return fmt.Errorf("no Markdown for version %s (%s)%s", r.VersionID, r.Status, reason)
	}
}

func (c *cli) clean(s string) string {
	if !c.terminal {
		return s
	}
	var out strings.Builder
	for _, r := range s {
		if (r < 0x20 && r != '\t' && r != '\n') || (r >= 0x7f && r <= 0x9f) {
			fmt.Fprintf(&out, "\\x%02x", r)
		} else {
			out.WriteRune(r)
		}
	}
	return out.String()
}

func (c *cli) getRendition(id, kind string, o options) error {
	versionSeg := o.fallback("version", "current")
	noWait := o.has("no-wait")
	deadline := clockNow().Add(renditionWaitTimeout)
	announced := false
	lastPendingReason := ""
	pendingMessage := func() error {
		reason := lastPendingReason
		if reason == "" {
			reason = "pending"
		}
		return fmt.Errorf("no %s rendition for %s: %s", kind, id, reason)
	}
	for {
		if timeUntil(deadline) <= 0 {
			return pendingMessage()
		}
		reqPath := itemPath(id) + "/versions/" + segment(versionSeg) + "/" + kind
		res, err := c.requestHeaderTimeout("GET", reqPath, payload{}, deadline)
		if err != nil {
			if !noWait && lastPendingReason != "" && errors.Is(err, errPollDeadline) {
				return pendingMessage()
			}
			return err
		}
		if res.StatusCode == http.StatusOK {
			res.Body = newIdleTimeoutBody(res.Body, renditionBodyIdleTimeout, renditionBodyIdleTimeout)
			ext := kind
			if kind == "cover" {
				ext = "png"
			}
			return c.saveDownload(res, o, id+"-"+kind+"."+ext, func(size int, target string) {
				c.note("Saved %s rendition (%d bytes) to %s\n", kind, size, target)
			})
		}
		retryHeader := res.Header.Get("Retry-After")
		reason := fmt.Sprintf("HTTP %d", res.StatusCode)
		var data struct {
			VersionID         string `json:"version_id"`
			Status            string `json:"status"`
			Reason            string `json:"reason"`
			RetryAfterSeconds int    `json:"retry_after_seconds"`
			RetryAfter        string `json:"retry_after"`
			Error             struct {
				Message string `json:"message"`
			} `json:"error"`
		}
		remaining := timeUntil(deadline)
		if remaining <= 0 {
			_ = res.Body.Close()
			return pendingMessage()
		}
		bodyTimer := time.AfterFunc(remaining, func() {
			_ = res.Body.Close()
		})
		decoded := json.NewDecoder(res.Body).Decode(&data) == nil
		bodyTimer.Stop()
		_ = res.Body.Close()
		if decoded {
			if data.Status != "" && data.Reason != "" {
				reason = data.Status + ": " + data.Reason
			} else if data.Error.Message != "" {
				reason = data.Error.Message
			}
		} else if res.StatusCode == http.StatusAccepted {
			reason = "incomplete pending response"
		}
		if res.StatusCode == http.StatusAccepted && decoded && (data.Status == "" || data.Status == "pending") && !noWait {
			if versionSeg == "current" {
				if data.VersionID == "" {
					return fmt.Errorf("no %s rendition for %s: incomplete pending response", kind, id)
				}
				versionSeg = data.VersionID
			}
			lastPendingReason = reason
			if lastPendingReason == "" || lastPendingReason == fmt.Sprintf("HTTP %d", http.StatusAccepted) {
				lastPendingReason = "pending"
			}
			remaining := timeUntil(deadline)
			delay := renditionPollDelay(retryHeader, data.RetryAfterSeconds, data.RetryAfter)
			if remaining > delay {
				if !announced {
					c.note("Waiting for %s rendition of %s…\n", kind, id)
					announced = true
				}
				renditionSleep(delay)
				continue
			}
		}
		return fmt.Errorf("no %s rendition for %s: %s", kind, id, reason)
	}
}

func (c *cli) download(args []string) error {
	o, err := parse(args, "version output force!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("download takes one item")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	versionID := o.get("version")
	if versionID == "" {
		details, err := apiJSON[itemResult](c, "GET", itemPath(id), payload{})
		if err != nil {
			return err
		}
		versionID = details.value.Item.CurrentVersionID
		if versionID == "" {
			return errors.New("the item has no version")
		}
	}
	res, err := c.request("GET", itemPath(id)+"/versions/"+segment(versionID)+"/content?download=1", payload{}, 0)
	if err != nil {
		return err
	}
	name := dispositionFilename(res.Header.Get("Content-Disposition"))
	if name == "" {
		name = id + ".bin"
	}
	return c.saveDownload(res, o, name, func(size int, target string) {
		c.note("Saved %d bytes (version %s) to %s\n", size, versionID, target)
	})
}

func dispositionFilename(header string) string {
	_, params, err := mime.ParseMediaType(header)
	if err != nil || params["filename"] == "" {
		return ""
	}
	name := path.Base(strings.ReplaceAll(params["filename"], "\\", "/"))
	if name == "." || name == ".." || !filepath.IsLocal(name) || strings.ContainsRune(name, 0) {
		return ""
	}
	return name
}

func (c *cli) saveDownload(res *http.Response, o options, name string, report func(int, string)) error {
	defer res.Body.Close()
	if o.get("output") == "-" {
		_, err := io.Copy(c.stdout, res.Body)
		return err
	}
	target, err := filepath.Abs(o.fallback("output", name))
	if err != nil {
		return err
	}
	// Read before opening the destination so a failed transfer never truncates it.
	data, err := io.ReadAll(res.Body)
	if err != nil {
		return err
	}
	flags := os.O_WRONLY | os.O_CREATE | os.O_EXCL
	if o.has("force") {
		flags = os.O_WRONLY | os.O_CREATE | os.O_TRUNC
	}
	file, err := os.OpenFile(target, flags, 0o644)
	if errors.Is(err, os.ErrExist) {
		return fmt.Errorf("%s exists; pass --force to overwrite it", target)
	}
	if err != nil {
		return fmt.Errorf("cannot write %s: %w", target, err)
	}
	written, writeErr := file.Write(data)
	if err := errors.Join(writeErr, file.Close()); err != nil {
		return fmt.Errorf("cannot write %s: %w", target, err)
	}
	report(written, target)
	return nil
}
