package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

type apiError struct {
	status        int
	code, message string
	body          json.RawMessage
}

func (e *apiError) Error() string {
	return fmt.Sprintf("%s (%s, HTTP %d)", e.message, e.code, e.status)
}

type payload struct {
	body        io.Reader
	contentType string
}

func jsonBody(value any) payload {
	// All request values come from flags or from a validated json.RawMessage.
	return payload{bytes.NewReader(jsonBytes(value)), "application/json"}
}

func jsonBytes(value any) []byte {
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		panic(err)
	}
	return bytes.TrimSuffix(buf.Bytes(), []byte("\n"))
}

func (c *cli) printJSON(raw []byte) {
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, bytes.TrimSpace(raw), "", "  "); err != nil {
		c.outputError = err
		return
	}
	c.out("%s\n", pretty.Bytes())
}

var (
	errPollDeadline = errors.New("within polling deadline")
	clockNow        = time.Now
)

func timeUntil(t time.Time) time.Duration {
	return t.Sub(clockNow())
}

type cancelOnCloseBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (b *cancelOnCloseBody) Close() error {
	err := b.ReadCloser.Close()
	b.cancel()
	return err
}

func send(auth config, method, path string, body payload, timeout time.Duration) (*http.Response, error) {
	return sendWithClient(auth, method, path, body, timeout, time.Time{})
}

func sendWithClient(auth config, method, path string, body payload, timeout time.Duration, headerDeadline time.Time) (*http.Response, error) {
	path = "/api/cli/" + strings.TrimPrefix(path, "/api/")
	var (
		req       *http.Request
		err       error
		reqCtx    context.Context
		cancelReq context.CancelFunc
		timer     *time.Timer
	)
	headerOnly := !headerDeadline.IsZero()
	if headerOnly {
		remaining := timeUntil(headerDeadline)
		if remaining <= 0 {
			return nil, fmt.Errorf("no answer from %s %w", auth.URL, errPollDeadline)
		}
		reqCtx, cancelReq = context.WithCancel(context.Background())
		timer = time.AfterFunc(remaining, cancelReq)
		req, err = http.NewRequestWithContext(reqCtx, method, auth.URL+path, body.body)
	} else {
		req, err = http.NewRequest(method, auth.URL+path, body.body)
	}
	if err != nil {
		if timer != nil {
			timer.Stop()
		}
		if cancelReq != nil {
			cancelReq()
		}
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if auth.Token != "" {
		req.Header.Set("Authorization", "Bearer "+auth.Token)
	}
	if body.contentType != "" {
		req.Header.Set("Content-Type", body.contentType)
	}
	client := http.Client{
		Transport: hubTransport{},
		CheckRedirect: func(next *http.Request, via []*http.Request) error {
			if len(via) >= 10 || next.URL.Scheme != req.URL.Scheme || next.URL.Host != req.URL.Host {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}
	if !headerOnly {
		client.Timeout = timeout
	}
	res, err := client.Do(req)
	if headerOnly {
		stopped := timer.Stop()
		timedOut := !stopped || reqCtx.Err() != nil
		if err != nil {
			cancelReq()
			if timedOut {
				return nil, fmt.Errorf("no answer from %s %w", auth.URL, errPollDeadline)
			}
			return nil, fmt.Errorf("could not reach %s: %w", auth.URL, err)
		}
		if !stopped {
			_ = res.Body.Close()
			cancelReq()
			return nil, fmt.Errorf("no answer from %s %w", auth.URL, errPollDeadline)
		}
		res.Body = &cancelOnCloseBody{ReadCloser: res.Body, cancel: cancelReq}
		return res, nil
	}
	if err != nil {
		var timeoutError interface{ Timeout() bool }
		if timeout != 0 && errors.As(err, &timeoutError) && timeoutError.Timeout() {
			if timeout < time.Second {
				return nil, fmt.Errorf("no answer from %s within %s", auth.URL, timeout.Round(time.Millisecond))
			}
			return nil, fmt.Errorf("no answer from %s within %d s", auth.URL, int(timeout.Seconds()))
		}
		return nil, fmt.Errorf("could not reach %s: %w", auth.URL, err)
	}
	return res, nil
}

func (c *cli) request(method, path string, body payload, timeout time.Duration) (*http.Response, error) {
	return c.requestInternal(method, path, body, timeout, time.Time{})
}

func (c *cli) requestHeaderTimeout(method, path string, body payload, deadline time.Time) (*http.Response, error) {
	return c.requestInternal(method, path, body, 0, deadline)
}

func (c *cli) requestInternal(method, path string, body payload, timeout time.Duration, headerDeadline time.Time) (*http.Response, error) {
	headerOnly := !headerDeadline.IsZero()
	auth, err := c.credentialsWithDeadline(headerDeadline)
	if err != nil {
		return nil, err
	}
	res, err := sendWithClient(auth, method, path, body, timeout, headerDeadline)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return res, nil
	}
	defer res.Body.Close()
	failure := &apiError{status: res.StatusCode, code: "error", message: res.Status}
	if headerOnly {
		remaining := timeUntil(headerDeadline)
		if remaining <= 0 {
			return nil, failure
		}
		errBodyTimer := time.AfterFunc(remaining, func() {
			_ = res.Body.Close()
		})
		defer errBodyTimer.Stop()
	}
	var envelope struct {
		Error json.RawMessage `json:"error"`
	}
	if json.NewDecoder(res.Body).Decode(&envelope) == nil {
		var detail map[string]any
		if json.Unmarshal(envelope.Error, &detail) == nil && detail != nil {
			failure.body = envelope.Error
			if code, ok := detail["code"].(string); ok && code != "" {
				failure.code = code
			}
			if message, ok := detail["message"].(string); ok && message != "" {
				failure.message = message
			}
		}
	}
	return nil, failure
}

// Keep the original JSON for --json so server fields outside the text display
// types are still returned to scripts.
type result[T any] struct {
	value T
	raw   json.RawMessage
}

func readJSON[T any](res *http.Response) (result[T], error) {
	defer res.Body.Close()
	var out result[T]
	data, err := io.ReadAll(res.Body)
	if err != nil {
		return out, err
	}
	if err := json.Unmarshal(data, &out.value); err != nil {
		return out, fmt.Errorf("invalid JSON response: %w", err)
	}
	out.raw = data
	return out, nil
}

func apiJSON[T any](c *cli, method, path string, body payload) (result[T], error) {
	return timedJSON[T](c, method, path, body, 0)
}

func timedJSON[T any](c *cli, method, path string, body payload, timeout time.Duration) (result[T], error) {
	res, err := c.request(method, path, body, timeout)
	if err != nil {
		return result[T]{}, err
	}
	return readJSON[T](res)
}
