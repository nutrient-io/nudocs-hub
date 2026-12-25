package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const sampleNetworkID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func fixtureNetwork(run dockerCommand) dockerCommand {
	return func(input string, args ...string) (string, error) {
		switch args[0] {
		case "info":
			if strings.Contains(strings.Join(args, " "), "DefaultAddressPools") {
				return `[{"Base":"172.20.0.0/16","Size":24}]`, nil
			}
		case "network":
			switch args[1] {
			case "ls":
				return sampleNetworkID, nil
			case "inspect":
				return sampleNetworkID + ` bridge other [{"Subnet":"172.20.0.0/16"}]`, nil
			}
		}
		return run(input, args...)
	}
}

func TestDoctorWarnsAboutExhaustion(t *testing.T) {
	f, c := newLocalFixture(t)
	var notices bytes.Buffer
	c.stderr = &notices
	if err := c.localWithRoutes("doctor", []string{"--port", f.port}, fixtureNetwork(f.docker), fakeRoutes); err != nil {
		t.Fatal(err)
	}
	output := notices.String() + c.stdout.(*bytes.Buffer).String()
	if !strings.Contains(output, "exhausted") || !strings.Contains(output, "nhub up --port "+f.port) {
		t.Fatalf("missing actionable pool warning: %s", output)
	}
	if f.up != 0 {
		t.Fatal("doctor started services")
	}
	if _, err := os.Stat(filepath.Join(c.configDir, "local", "stack.json")); !os.IsNotExist(err) {
		t.Fatal("doctor wrote state")
	}
}

func prefixes(cidrs ...string) []netip.Prefix {
	var out []netip.Prefix
	for _, cidr := range cidrs {
		out = append(out, netip.MustParsePrefix(cidr))
	}
	return out
}

func fakeRoutes() ([]netip.Prefix, error) {
	return prefixes("172.28.0.0/23", "172.28.2.99/32", "172.28.3.128/25"), nil
}

func TestPoolCapacity(t *testing.T) {
	for _, tt := range []struct {
		raw  string
		used []netip.Prefix
		want bool
	}{
		{`[{"Base":"172.20.0.0/16","Size":24}]`, prefixes("172.20.1.0/24"), true},
		{`[{"Base":"172.20.0.0/16","Size":24}]`, prefixes("172.16.0.0/12"), false},
		{`[{"Base":"192.168.0.0/23","Size":24}]`, prefixes("192.168.1.96/27", "192.168.0.99/32"), false},
		{`[{"Base":"192.168.0.0/23","Size":24}]`, prefixes("192.168.0.10/32", "192.168.0.20/32"), true},
		{`[{"Base":"192.168.0.0/24","Size":24},{"Base":"10.0.0.0/8","Size":28}]`, prefixes("192.168.0.0/16"), true},
		{`[{"Base":"255.255.255.0/24","Size":32}]`, prefixes("255.255.255.0/24"), false},
	} {
		got, err := defaultCapacity(tt.raw, tt.used)
		if err != nil || got != tt.want {
			t.Fatalf("%s: got %v, %v", tt.raw, got, err)
		}
	}
	for _, raw := range []string{"null", "", "[]", "{}", "bad", `[{"Base":"fd00::/48","Size":64}]`, `[{"Base":"10.0.0.0/8","Size":7}]`, `[{"Base":"10.0.0.0/8","Size":33}]`} {
		if _, err := defaultCapacity(raw, nil); err == nil {
			t.Errorf("accepted unknown pool %q", raw)
		}
	}
}

func TestDoctorPoolAvailability(t *testing.T) {
	for _, tt := range []struct {
		name, raw string
		unknown   bool
	}{
		{"available", `[{"Base":"10.0.0.0/8","Size":24}]`, false},
		{"no pool data", "null", true},
		{"truncated list", `[{"Base":"10.0.0.0/8","Size":24},{}]`, true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			f, c := newLocalFixture(t)
			var notices bytes.Buffer
			c.stderr = &notices
			run := func(input string, args ...string) (string, error) {
				if args[0] == "info" && strings.Contains(args[len(args)-1], "DefaultAddressPools") {
					return tt.raw, nil
				}
				return fixtureNetwork(f.docker)(input, args...)
			}
			if err := c.localWithRoutes("doctor", []string{"--port", f.port}, run, func() ([]netip.Prefix, error) { t.Fatal("unneeded host inspection"); return nil, nil }); err != nil {
				t.Fatal(err)
			}
			report := notices.String() + c.stdout.(*bytes.Buffer).String()
			if strings.Contains(report, "exhausted") || strings.Contains(report, "could not be determined") != tt.unknown || strings.Count(report, "nhub up --port "+f.port) != 1 || !strings.Contains(report, "Port "+f.port+" is available") {
				t.Fatal(report)
			}
		})
	}
}

func TestPoolPendingNetwork(t *testing.T) {
	s := localStack{Project: "project", Subnet: "172.28.0.0/24", Port: 9090}
	fullVPN := func() ([]netip.Prefix, error) { return prefixes("0.0.0.0/1", "128.0.0.0/1"), nil }
	if err := s.checkPendingSubnet(fixtureNetwork(nil), fullVPN); err == nil || !strings.Contains(err.Error(), "saved subnet") || !strings.Contains(err.Error(), "nhub up --port 9090") || strings.Contains(err.Error(), "automatic network capacity") {
		t.Fatal("gave the wrong recovery advice for an interrupted startup")
	}
	for _, id := range []string{"project 172.28.0.0/24", "other 172.28.0.0/24", "project 172.18.0.0/24"} {
		run := func(input string, args ...string) (string, error) {
			if args[1] == "ls" {
				return sampleNetworkID, nil
			}
			if args[len(args)-1] == "project_default" {
				return id, nil
			}
			return sampleNetworkID + " bridge project_default []", nil
		}
		err := s.checkPendingSubnet(run, fakeRoutes)
		if (err == nil) != (id == "project 172.28.0.0/24") {
			t.Fatalf("unexpected network reuse for %s: %v", id, err)
		}
	}
}

func TestPoolNeverReconfiguresRetainedProject(t *testing.T) {
	f, c := newLocalFixture(t)
	if err := c.local("up", []string{"--port", f.port}, f.docker); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(c.configDir, "local", "stack.json")
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	attempts := 0
	run := func(input string, args ...string) (string, error) {
		if args[0] == "network" {
			t.Fatal("tried to select new network")
		}
		if args[0] == "compose" && len(args) > 5 && args[5] == "up" {
			attempts++
			return "", errAddressPools
		}
		return f.docker(input, args...)
	}
	err = c.local("up", nil, run)
	if !errors.Is(err, errAddressPools) || attempts != 1 || !strings.Contains(err.Error(), "nhub doctor --verbose --port "+f.port) {
		t.Fatalf("unexpected recovery %d %v", attempts, err)
	}
	after, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("retained profile changed")
	}
}

func TestPoolSelection(t *testing.T) {
	for _, tt := range []struct {
		used []netip.Prefix
		want string
	}{
		{prefixes("172.28.0.0/23", "172.28.2.48/28", "172.28.3.4/32"), "172.28.4.0/24"},
		{prefixes("172.16.0.0/12", "10.0.0.0/8"), "192.168.0.0/24"},
		{prefixes("0.0.0.0/1", "128.0.0.0/1"), ""},
		{prefixes("172.16.0.0/12", "10.0.0.0/8", "192.168.0.0/16"), ""},
	} {
		if got := privateSubnet(tt.used); got != tt.want {
			t.Errorf("expected %s got %s", tt.want, got)
		}
	}
	for _, msg := range []string{"address pools", "address pools denied", "port is already allocated", "pool overlaps with other one on this address space", "unauthorized"} {
		if poolExhaustion(msg) {
			t.Fatal("unrelated error triggered retry")
		}
	}
	if !poolExhaustion("Error response from daemon: all predefined address pools have been fully subnetted") || !poolExhaustion("could not find an available, non-overlapping IPv4 address pool among the defaults to assign to the network") {
		t.Fatal("missed daemon error")
	}
}

func TestPoolInventoryIncomplete(t *testing.T) {
	for _, data := range []string{"", "short", "bridge other null", "bridge other []", "bridge other [null]", "bridge other not-json", `bridge other [{"Subnet":"not-a-subnet"}]`, `bridge project_default [{"Subnet":"10.2.0.0/16"}]`} {
		run := func(_ string, args ...string) (string, error) {
			if args[1] == "ls" {
				return sampleNetworkID, nil
			}
			return sampleNetworkID + " " + data, nil
		}
		if _, err := dockerPrefixes(run, "project"); err == nil {
			t.Errorf("accepted %q", data)
		}
	}
	listed := 0
	run := func(_ string, args ...string) (string, error) {
		if args[1] == "ls" {
			listed++
			if listed > 1 {
				return strings.Repeat("b", 64), nil
			}
			return sampleNetworkID, nil
		}
		return sampleNetworkID + " host host null", nil
	}
	if _, err := dockerPrefixes(run, "project"); err == nil {
		t.Fatal("did not reject changed inventory")
	}
}

func TestPoolRecovery(t *testing.T) {
	f, c := newLocalFixture(t)
	var notices bytes.Buffer
	c.stderr = &notices
	attempts := 0
	path := filepath.Join(c.configDir, "local", "stack.json")
	read := func() localStack {
		var s localStack
		data, err := os.ReadFile(path)
		if err != nil || json.Unmarshal(data, &s) != nil {
			t.Fatal("missing stack state")
		}
		return s
	}
	var project string
	run := fixtureNetwork(func(input string, args ...string) (string, error) {
		if len(args) > 5 && args[0] == "compose" && args[5] == "up" {
			attempts++
			s := read()
			if attempts == 1 {
				project = s.Project
				if s.Subnet != "" || strings.Contains(input, "ipam:") {
					t.Fatal("must try defaults first")
				}
				return "", errAddressPools
			}
			if s.Project != project || s.Subnet != "172.28.4.0/24" || !strings.Contains(input, "subnet: "+s.Subnet) {
				t.Fatal("did not persist the safe subnet on this same project before retry")
			}
		}
		return f.docker(input, args...)
	})
	if err := c.localWithRoutes("up", []string{"--port", f.port}, run, fakeRoutes); err != nil {
		t.Fatal(err)
	}
	if attempts != 2 || !read().Started || !strings.Contains(notices.String(), "Retrying") {
		t.Fatal("expected one successful retry")
	}
	never := func() ([]netip.Prefix, error) { t.Fatal("reselected the subnet"); return nil, nil }
	for _, action := range []string{"doctor", "up", "stop"} {
		if err := c.localWithRoutes(action, nil, run, never); err != nil {
			t.Fatal(err)
		}
	}
	if attempts != 3 || read().Subnet != "172.28.4.0/24" {
		t.Fatal("restarting lost the subnet")
	}
}

func TestPoolNoUnsafeRetry(t *testing.T) {
	for _, reason := range []string{"partial routes", "VPN", "unknown networks", "engine", "containers", "volumes", "explicit", "unrelated", "second failure"} {
		t.Run(reason, func(t *testing.T) {
			f, c := newLocalFixture(t)
			var notes bytes.Buffer
			c.stderr = &notes
			opts := []string{"--port", f.port}
			if reason == "explicit" {
				opts = append(opts, "--subnet", "172.18.1.0/24")
			}
			host := func() ([]netip.Prefix, error) {
				switch reason {
				case "partial routes":
					return prefixes("172.28.0.0/24"), errLocalRoutes
				case "VPN":
					return prefixes("0.0.0.0/1", "128.0.0.0/1"), nil
				}
				return fakeRoutes()
			}
			attempts := 0
			run := func(input string, args ...string) (string, error) {
				if attempts > 0 {
					switch reason {
					case "engine":
						if args[0] == "info" {
							return "other", nil
						}
					case "containers":
						if args[0] == "ps" {
							return "unexpected", nil
						}
					case "volumes":
						if args[0] == "volume" {
							return "collision", nil
						}
					case "unknown networks":
						if args[0] == "network" {
							return "", errors.New("sensitive daemon text")
						}
					}
				}
				if len(args) > 5 && args[0] == "compose" && args[5] == "up" {
					attempts++
					if reason == "unrelated" {
						return "", errors.New("pull failed")
					}
					return "", errAddressPools
				}
				return fixtureNetwork(f.docker)(input, args...)
			}
			err := c.localWithRoutes("up", opts, run, host)
			want := 1
			if reason == "second failure" {
				want = 2
			}
			if err == nil || attempts != want || strings.Contains(err.Error(), "sensitive") {
				t.Fatalf("attempts %d, err %v", attempts, err)
			}
			if reason == "partial routes" || reason == "VPN" {
				if err := c.localWithRoutes("doctor", opts, run, host); err != nil {
					t.Fatal(err)
				}
				output := notes.String() + c.stdout.(*bytes.Buffer).String()
				if strings.Count(output, "nhub up --port") != 1 {
					t.Fatal("conflicting doctor guidance")
				}
				if reason == "partial routes" {
					want := "nhub up --port " + f.port + " --subnet 172.28.1.0/24"
					if !strings.Contains(output, want) || !strings.Contains(err.Error(), want) {
						t.Fatal("missing concrete fallback")
					}
				} else if strings.Contains(err.Error(), "--subnet") {
					t.Fatal("suggested an overlapping /24")
				}
			}
			if reason == "second failure" {
				vpn := func() ([]netip.Prefix, error) { return prefixes("172.28.0.0/16"), nil }
				err := c.localWithRoutes("up", opts, run, vpn)
				if err == nil || attempts != 2 || !strings.Contains(err.Error(), "saved subnet") {
					t.Fatal("reused stale selection after VPN change")
				}
			}
		})
	}
}
