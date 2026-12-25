//go:build !windows

package main

import (
	"context"
	"encoding/json"
	"net/netip"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// Bound the numeric, local-only route dump. A warning can indicate a partial
// dump even if the command exited successfully.
type routeOutput []byte

func (b *routeOutput) Write(data []byte) (int, error) {
	if len(*b)+len(data) > 8<<20 {
		return 0, errLocalRoutes
	}
	*b = append(*b, data...)
	return len(data), nil
}

func localIPv4Routes() ([]netip.Prefix, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.CommandContext(ctx, "/usr/sbin/netstat", "-rn", "-f", "inet")
	case "linux":
		// VPNs may install policy routes outside the main table.
		cmd = exec.CommandContext(ctx, "ip", "-j", "-4", "route", "show", "table", "all")
	default:
		return nil, errLocalRoutes
	}
	var out, warnings routeOutput
	cmd.Env = []string{"LC_ALL=C"}
	cmd.Stdout, cmd.Stderr = &out, &warnings
	cmd.WaitDelay = time.Second
	if cmd.Run() != nil || len(warnings) != 0 {
		return nil, errLocalRoutes
	}
	if runtime.GOOS == "darwin" {
		return darwinRoutes(string(out))
	}
	return linuxRoutes(out)
}

func linuxRoutes(data []byte) ([]netip.Prefix, error) {
	var rows []struct{ Dst string }
	if json.Unmarshal(data, &rows) != nil {
		return nil, errLocalRoutes
	}
	var routes []netip.Prefix
	for _, row := range rows {
		if row.Dst == "default" {
			continue
		}
		dst := row.Dst
		if !strings.Contains(dst, "/") {
			dst += "/32"
		}
		p, err := netip.ParsePrefix(dst)
		if err != nil {
			return nil, errLocalRoutes
		}
		routes = append(routes, p)
	}
	return checkedLocalRoutes(routes)
}

func darwinRoutes(data string) ([]netip.Prefix, error) {
	if !strings.HasSuffix(data, "\n") {
		return nil, errLocalRoutes
	}
	var routes []netip.Prefix
	header := false
	for line := range strings.SplitSeq(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if !header {
			switch strings.Join(fields, " ") {
			case "Routing tables", "Internet:":
				continue
			case "Destination Gateway Flags Netif Expire":
				header = true
				continue
			}
			return nil, errLocalRoutes
		}
		if len(fields) < 4 || len(fields) > 5 {
			return nil, errLocalRoutes
		}
		if fields[0] == "default" {
			continue
		}
		// netstat abbreviates networks, e.g. 172.16/12, 192.168.1 and
		// split VPN routes 0/1 and 128/1.
		addr, mask, explicit := strings.Cut(fields[0], "/")
		dots := strings.Count(addr, ".")
		if dots > 3 {
			return nil, errLocalRoutes
		}
		if !explicit {
			mask = strconv.Itoa(8 * (dots + 1))
		}
		p, err := netip.ParsePrefix(addr + strings.Repeat(".0", 3-dots) + "/" + mask)
		if err != nil {
			return nil, errLocalRoutes
		}
		routes = append(routes, p)
	}
	return checkedLocalRoutes(routes)
}
