//go:build !windows

package main

import (
	"bytes"
	"io"
	"net/netip"
	"slices"
	"testing"
)

func TestLocalRoutesBoundedOutput(t *testing.T) {
	var out routeOutput
	src := io.LimitReader(bytes.NewReader(make([]byte, (8<<20)+1)), (8<<20)+1)
	if _, err := io.Copy(&out, src); err != errLocalRoutes {
		t.Fatal("accepted oversized route dump")
	}
}

const darwinRouteHeader = "Routing tables\n\nInternet:\nDestination  Gateway   Flags    Netif Expire\n"

func TestLocalRoutesLANAndVPN(t *testing.T) {
	darwin, darwinErr := darwinRoutes(darwinRouteHeader + `default  192.168.1.1  UGScg  en0
192.168.1  link#6  UCS  en0  !
172.16/12  link#9  UCS  utun1
10.2.3.4   10.2.3.4 UH  utun2
0/1        link#9  UCS  utun1
128/1      link#9  UCS  utun1
`)
	linux, linuxErr := linuxRoutes([]byte(`[
{"dst":"default","gateway":"192.168.1.1"},
{"dst":"0.0.0.0/0","table":123},
{"dst":"192.168.1.0/24","dev":"eth0"},
{"dst":"172.16.0.0/12","table":456,"dev":"tun0"},
{"dst":"10.2.3.4","type":"local"},
{"dst":"0.0.0.0/1","dev":"tun0"},
{"dst":"128.0.0.0/1","dev":"tun0"}]`))
	want := []netip.Prefix{
		netip.MustParsePrefix("192.168.1.0/24"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("10.2.3.4/32"),
		netip.MustParsePrefix("0.0.0.0/1"),
		netip.MustParsePrefix("128.0.0.0/1"),
	}
	if darwinErr != nil || linuxErr != nil || !slices.Equal(darwin, want) || !slices.Equal(linux, want) {
		t.Fatalf("Darwin %v (%v), Linux %v (%v), want %v", darwin, darwinErr, linux, linuxErr, want)
	}
}

func TestLocalRoutesRejectPartialDumps(t *testing.T) {
	if got, err := darwinRoutes(darwinRouteHeader + "10/8 link#6 UCS utun"); err != errLocalRoutes || got != nil {
		t.Fatal("accepted truncated Darwin dump")
	}
	for _, row := range []string{"unknown route", "10.1.2.3/8 link#6 UCS utun0", "10/33 link#6 UCS utun0", "bad link#6 UCS en0"} {
		got, err := darwinRoutes(darwinRouteHeader + "192.168.1 link#6 UCS en0\n" + row + "\n")
		if got != nil || err != errLocalRoutes {
			t.Errorf("accepted malformed Darwin row %q", row)
		}
	}
	for _, row := range []string{`{}`, `{"dst":"bad"}`, `{"dst":"::/1"}`, `{"dst":"10.0.0.0/0"}`, `{"dst":"10.1.2.3"`} {
		got, err := linuxRoutes([]byte(`[{"dst":"192.168.1.0/24"},` + row + "]"))
		if got != nil || err != errLocalRoutes {
			t.Errorf("accepted malformed Linux row %q", row)
		}
	}
}
