package main

import (
	"errors"
	"net"
	"net/netip"
)

// Do not propagate host addresses, interface names, or command output.
var errLocalRoutes = errors.New("cannot verify local IPv4 networks and routes")

func localHostPrefixes() ([]netip.Prefix, error) {
	// Include all assigned addresses, even on temporarily inactive interfaces.
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, errLocalRoutes
	}
	interfaces, err := localInterfacePrefixes(addrs)
	if err != nil {
		return nil, err
	}
	routes, err := localIPv4Routes()
	if err != nil {
		// Still exclude known LANs from any manually confirmed suggestion.
		return interfaces, errLocalRoutes
	}
	return append(interfaces, routes...), nil
}

// Only a true default can be ignored. A split VPN can cover all private
// ranges using just two /1s. A default by itself is insufficient evidence.
func checkedLocalRoutes(rows []netip.Prefix) ([]netip.Prefix, error) {
	routes := rows[:0]
	for _, p := range rows {
		if !p.IsValid() || !p.Addr().Is4() || p != p.Masked() {
			return nil, errLocalRoutes
		}
		if p.Bits() != 0 {
			routes = append(routes, p)
		}
	}
	if len(routes) == 0 {
		return nil, errLocalRoutes
	}
	return routes, nil
}

func localInterfacePrefixes(addrs []net.Addr) ([]netip.Prefix, error) {
	var prefixes []netip.Prefix
	for _, addr := range addrs {
		var p netip.Prefix
		switch a := addr.(type) {
		case *net.IPNet:
			p, _ = netip.ParsePrefix(a.String())
		case *net.IPAddr: // Windows anycast addresses have no mask.
			ip, _ := netip.AddrFromSlice(a.IP)
			ip = ip.Unmap()
			p = netip.PrefixFrom(ip, ip.BitLen())
		}
		if !p.IsValid() {
			return nil, errLocalRoutes
		}
		if p.Addr().Is4() {
			prefixes = append(prefixes, p.Masked())
		}
	}
	if len(prefixes) == 0 {
		return nil, errLocalRoutes
	}
	return prefixes, nil
}
