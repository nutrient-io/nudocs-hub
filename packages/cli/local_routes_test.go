package main

import (
	"net"
	"net/netip"
	"os"
	"slices"
	"testing"
)

func TestLocalInterfacePrefixes(t *testing.T) {
	public := &net.IPNet{IP: net.ParseIP("203.0.113.77"), Mask: net.CIDRMask(24, 32)}
	tunnel := &net.IPNet{IP: net.ParseIP("10.8.1.41"), Mask: net.CIDRMask(32, 32)}
	anycast := &net.IPAddr{IP: net.ParseIP("192.168.5.12")}
	v6 := &net.IPNet{IP: net.ParseIP("2001:db8::1"), Mask: net.CIDRMask(64, 128)}
	bad := &net.IPNet{IP: net.ParseIP("10.0.1.7"), Mask: net.IPv4Mask(255, 0, 255, 0)}
	for _, tc := range []struct {
		addrs []net.Addr
		want  []netip.Prefix
	}{
		{[]net.Addr{public, v6}, []netip.Prefix{netip.MustParsePrefix("203.0.113.0/24")}},
		{[]net.Addr{tunnel, anycast}, []netip.Prefix{netip.MustParsePrefix("10.8.1.41/32"), netip.MustParsePrefix("192.168.5.12/32")}},
		{[]net.Addr{public, bad}, nil},
		{[]net.Addr{public, &net.UnixAddr{}}, nil},
		{[]net.Addr{v6}, nil},
		{nil, nil},
	} {
		got, err := localInterfacePrefixes(tc.addrs)
		if !slices.Equal(got, tc.want) || (err != nil) != (tc.want == nil) {
			t.Errorf("got %v, %v, want %v", got, err, tc.want)
		}
	}
}

func TestLocalRoutesPublicOnly(t *testing.T) {
	public := netip.MustParsePrefix("203.0.113.0/24")
	gateway := netip.MustParsePrefix("0.0.0.0/0")
	for _, rows := range [][]netip.Prefix{nil, {gateway}, {public, {}}} {
		if got, err := checkedLocalRoutes(rows); err != errLocalRoutes || got != nil {
			t.Fatal("accepted incomplete route inventory")
		}
	}
	got, err := checkedLocalRoutes([]netip.Prefix{gateway, public})
	if err != nil || !slices.Equal(got, []netip.Prefix{public}) {
		t.Fatal("expected public route to survive default filtering")
	}
}

// Opt in because the host may have no IPv4 connectivity or no routing tools.
func TestLocalHostPrefixesNative(t *testing.T) {
	if os.Getenv("NHUB_TEST_LOCAL_ROUTES") != "1" {
		t.Skip("set NHUB_TEST_LOCAL_ROUTES=1 to check this host")
	}
	got, err := localHostPrefixes()
	if err != nil || len(got) == 0 {
		t.Fatal("host inventory unavailable")
	}
	for _, p := range got {
		if !p.IsValid() || !p.Addr().Is4() || p != p.Masked() {
			t.Fatal("invalid host prefix")
		}
	}
	t.Logf("read %d local IPv4 prefixes", len(got))
}
