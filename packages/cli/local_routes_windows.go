package main

import (
	"net/netip"
	"unsafe"

	"golang.org/x/sys/windows"
)

func localIPv4Routes() ([]netip.Prefix, error) {
	var table *windows.MibIpForwardTable2
	if windows.GetIpForwardTable2(windows.AF_INET, &table) != nil || table == nil {
		return nil, errLocalRoutes
	}
	defer windows.FreeMibTable(unsafe.Pointer(table))

	var routes []netip.Prefix
	for _, row := range table.Rows() {
		dst := row.DestinationPrefix
		if dst.Prefix.Family != windows.AF_INET {
			return nil, errLocalRoutes
		}
		// SOCKADDR_INET is a union. AF_INET selects its IPv4 member.
		sa := (*windows.RawSockaddrInet4)(unsafe.Pointer(&dst.Prefix))
		p := netip.PrefixFrom(netip.AddrFrom4(sa.Addr), int(dst.PrefixLength))
		routes = append(routes, p)
	}
	return checkedLocalRoutes(routes)
}
