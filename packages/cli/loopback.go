package main

import (
	"context"
	"net"
	"net/http"
	"strings"
	"time"
)

// Keep the original URL, Host header, and redirect policy. Only the dial
// destination changes for plain HTTP localhost names. In particular a proxy
// configured for remote HTTPS traffic must never see local bearer tokens.
type hubTransport struct{}

func (hubTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	host := strings.ToLower(r.URL.Hostname())
	if r.URL.Scheme == "http" && (host == "localhost" || strings.HasSuffix(host, ".localhost")) {
		return localHTTP.RoundTrip(r)
	}
	return http.DefaultTransport.RoundTrip(r)
}

var localHTTP = &http.Transport{
	IdleConnTimeout: 90 * time.Second,
	DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(address)
		if err != nil {
			return nil, err
		}
		d := net.Dialer{Timeout: 5 * time.Second}
		conn, err := d.DialContext(ctx, network, net.JoinHostPort("127.0.0.1", port))
		// The CLI-managed Hub binds to IPv4 only. Its credentials must
		// never follow an IPv4 connection failure to an IPv6 service.
		if err == nil || ctx.Err() != nil || strings.EqualFold(host, "hub.localhost") {
			return conn, err
		}
		return d.DialContext(ctx, network, net.JoinHostPort("::1", port))
	},
}
