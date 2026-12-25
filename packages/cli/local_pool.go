package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
)

var errAddressPools = errors.New("Docker's automatic address pools are exhausted")
var errNetworkInventory = errors.New("could not verify Docker's network inventory")
var errProjectNetwork = errors.New("this project already has a Docker network")

func poolExhaustion(message string) bool {
	msg := strings.ToLower(message)
	return strings.Contains(msg, "all predefined address pools have been fully subnetted") ||
		strings.Contains(msg, "could not find an available, non-overlapping ipv4 address pool among the defaults")
}

// List only the data needed to avoid overlap. Reject missing inspect results,
// unknown address ranges and networks added or removed during the read.
func dockerPrefixes(run dockerCommand, project string) ([]netip.Prefix, error) {
	list := func() ([]string, error) {
		raw, err := run("", "network", "ls", "-q", "--no-trunc")
		ids := strings.Fields(raw)
		if err != nil || len(ids) == 0 {
			return nil, errNetworkInventory
		}
		slices.Sort(ids)
		for i, id := range ids {
			if len(id) != 64 || strings.Trim(id, "0123456789abcdef") != "" || (i > 0 && ids[i-1] == id) {
				return nil, errNetworkInventory
			}
		}
		return ids, nil
	}
	ids, err := list()
	if err != nil {
		return nil, err
	}
	var used []netip.Prefix
	for batch := range slices.Chunk(ids, 100) {
		args := []string{"network", "inspect", "--format", "{{.Id}} {{.Driver}} {{.Name}} {{json .IPAM.Config}}"}
		raw, err := run("", append(args, batch...)...)
		lines := strings.Split(raw, "\n")
		if err != nil || len(lines) != len(batch) {
			return nil, errNetworkInventory
		}
		for i, line := range lines {
			fields := strings.SplitN(strings.TrimSuffix(line, "\r"), " ", 4)
			if len(fields) != 4 || fields[0] != batch[i] || fields[1] == "" || fields[2] == "" {
				return nil, errNetworkInventory
			}
			if fields[2] == project+"_default" {
				return nil, errProjectNetwork
			}
			var ranges []struct{ Subnet string }
			if json.Unmarshal([]byte(fields[3]), &ranges) != nil {
				return nil, errNetworkInventory
			}
			if len(ranges) == 0 && fields[1] != "host" && fields[1] != "null" {
				return nil, errNetworkInventory
			}
			for _, item := range ranges {
				prefix, err := netip.ParsePrefix(item.Subnet)
				if err != nil || prefix.Addr().Is4In6() {
					return nil, errNetworkInventory
				}
				if prefix.Addr().Is4() {
					used = append(used, prefix.Masked())
				}
			}
		}
	}
	after, err := list()
	if err != nil || !slices.Equal(ids, after) {
		return nil, errNetworkInventory
	}
	return used, nil
}

// Advance over sorted occupied ranges, including more-specific host and VPN
// routes. Use 64-bit exclusive bounds so 255.255.255.255 cannot wrap to zero.
func freeBlock(base netip.Prefix, bits int, used []netip.Prefix) (netip.Prefix, bool) {
	start := func(p netip.Prefix) uint64 {
		ip := p.Masked().Addr().As4()
		return uint64(binary.BigEndian.Uint32(ip[:]))
	}
	size := func(n int) uint64 { return 1 << (32 - n) }
	first := start(base)
	end := first + size(base.Bits())
	step := size(bits)
	for _, p := range used {
		lo := start(p)
		if lo >= first+step {
			break
		}
		if hi := lo + size(p.Bits()); hi > first {
			first = (hi + step - 1) &^ (step - 1)
			if first >= end {
				return netip.Prefix{}, false
			}
		}
	}
	var ip [4]byte
	binary.BigEndian.PutUint32(ip[:], uint32(first))
	return netip.PrefixFrom(netip.AddrFrom4(ip), bits), true
}

func sortPrefixes(used []netip.Prefix) {
	slices.SortFunc(used, func(a, b netip.Prefix) int { return a.Addr().Compare(b.Addr()) })
}

// DefaultAddressPools is optional. Absence or malformed output is not proof
// that the default allocator has any capacity.
func defaultCapacity(raw string, used []netip.Prefix) (bool, error) {
	var pools []struct {
		Base string
		Size int
	}
	if json.Unmarshal([]byte(raw), &pools) != nil {
		return false, errNetworkInventory
	}
	sortPrefixes(used)
	seen, available := false, false
	for _, pool := range pools {
		p, err := netip.ParsePrefix(pool.Base)
		if err != nil || p != p.Masked() || p.Addr().Is4In6() || pool.Size < p.Bits() || pool.Size > p.Addr().BitLen() || pool.Size == 0 {
			return false, errNetworkInventory
		}
		if !p.Addr().Is4() {
			continue
		}
		seen = true
		_, ok := freeBlock(p, pool.Size, used)
		available = available || ok
	}
	if !seen {
		return false, errNetworkInventory
	}
	return available, nil
}

type hostPrefixes func() ([]netip.Prefix, error)

func privateSubnet(used []netip.Prefix) string {
	sortPrefixes(used)
	for _, cidr := range []string{"172.28.0.0/14", "172.16.0.0/12", "10.0.0.0/8", "192.168.0.0/16"} {
		if p, ok := freeBlock(netip.MustParsePrefix(cidr), 24, used); ok {
			return p.String()
		}
	}
	return ""
}

func subnetChoice(used []netip.Prefix, host hostPrefixes) (string, bool) {
	routes, err := host()
	for _, p := range routes {
		if !p.IsValid() || !p.Addr().Is4() || p != p.Masked() {
			return "", false
		}
	}
	return privateSubnet(append(used, routes...)), err == nil && len(routes) > 0
}

func (s localStack) networkHelp(subnet string) string {
	if subnet == "" {
		if s.Subnet != "" {
			return fmt.Sprintf("Restore access to Docker's network list and local routes, and resolve any conflict with the saved subnet before retrying:\n  nhub up --port %d", s.Port)
		}
		return fmt.Sprintf("No verified free /24. Ask your network administrator for an unused private /24 or restore Docker's automatic network capacity. Once capacity is available, retry:\n  nhub up --port %d", s.Port)
	}
	return fmt.Sprintf("Only after checking this /24 is unused on Docker, your LAN and VPN, run:\n  nhub up --port %d --subnet %s", s.Port, subnet)
}

// Return a warning only when we have evidence of exhaustion or are unable
// to estimate capacity. The daemon remains authoritative at startup.
func (s localStack) poolWarning(run dockerCommand, host hostPrefixes) string {
	unknown := fmt.Sprintf("Docker address pool capacity could not be determined. Docker will check at startup. Run:\n  nhub up --port %d", s.Port)
	raw, err := run("", "info", "--format", "{{json .DefaultAddressPools}}")
	if err != nil || raw == "" || raw == "null" {
		return unknown
	}
	used, err := dockerPrefixes(run, s.Project)
	if err != nil {
		return unknown
	}
	available, err := defaultCapacity(raw, used)
	if err != nil {
		return unknown
	}
	if available {
		return ""
	}
	const warning = "Docker's automatic IPv4 pools appear exhausted. "
	subnet, checked := subnetChoice(used, host)
	if checked && subnet != "" {
		return warning + fmt.Sprintf("If Docker cannot allocate a network, Hub will check local routes and retry once with a private /24. Run:\n  nhub up --port %d", s.Port)
	}
	return warning + "Automatic recovery is unavailable. " + s.networkHelp(subnet)
}

// A previous attempt may have stopped after saving the subnet but before
// creating the network. Do not apply a stale selection over a newly added VPN.
func (s localStack) checkPendingSubnet(run dockerCommand, host hostPrefixes) error {
	used, err := dockerPrefixes(run, s.Project)
	if errors.Is(err, errProjectNetwork) {
		// Compose may have created the network before an interrupted startup.
		// Only resume it when the project and actual subnet both match.
		raw, inspectErr := run("", "network", "inspect", "--format", `{{index .Labels "com.docker.compose.project"}} {{range .IPAM.Config}}{{.Subnet}} {{end}}`, s.Project+"_default")
		if inspectErr != nil || raw != s.Project+" "+s.Subnet {
			return errors.New("cannot verify the existing project network; inspect Docker before restarting")
		}
		return nil
	}
	if err != nil {
		return fmt.Errorf("%w. %s", err, s.networkHelp(""))
	}
	routes, routeErr := host()
	current := netip.MustParsePrefix(s.Subnet)
	conflict := slices.ContainsFunc(append(used, routes...), current.Overlaps)
	if !conflict && routeErr == nil && len(routes) > 0 {
		return nil
	}
	alternative := privateSubnet(append(used, routes...))
	return fmt.Errorf("the saved subnet could not be verified after an interrupted start. %s", s.networkHelp(alternative))
}

// The original compose attempt can leave project volumes even when it cannot
// allocate a network. Never change networking under a container or migrate a
// retained project. Persist the selected subnet before creating anything.
func (c *cli) recoverPool(s *localStack, run dockerCommand, dir string, host hostPrefixes) error {
	engine, err := localEngine(run)
	if err != nil || engine != s.Engine {
		return errors.New("cannot confirm the original Docker engine; check the selected context")
	}
	used, err := dockerPrefixes(run, s.Project)
	if err != nil {
		return fmt.Errorf("%w. %s", err, s.networkHelp(""))
	}
	subnet, ok := subnetChoice(used, host)
	if !ok || subnet == "" {
		return fmt.Errorf("%w. %s", errAddressPools, s.networkHelp(subnet))
	}
	s.Subnet = subnet
	if running, err := s.validate(run, false); err != nil {
		return err
	} else if running {
		return errors.New("project started during network selection")
	}
	ids, err := run("", "ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project="+s.Project)
	if err != nil || ids != "" {
		return errors.New("cannot change networking with existing or unknown project containers; inspect Docker before retrying")
	}
	if err := s.save(dir); err != nil {
		return err
	}
	c.note("Docker's automatic address pools are exhausted. Retrying this project once with %s.\n", subnet)
	return nil
}
