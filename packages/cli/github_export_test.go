package main

import (
	"crypto/rand"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestGitHubJSONLines(t *testing.T) {
	name := filepath.Join(t.TempDir(), "filtered.json")
	id := rand.Text()
	g := githubRegistration{Owner: 42, Created: time.Now().Add(-time.Minute), ClientDigest: vcSHA([]byte(id))}
	encode := func(client string) string {
		b, _ := json.Marshal(githubDestroyEvent{ActorID: 42, Created: time.Now().UnixMilli(), Action: "integration.destroy", ClientID: client})
		return string(b)
	}
	hit, other := encode(id), encode(rand.Text())
	for _, tc := range []struct {
		raw string
		ok  bool
	}{{other + "\r\n" + hit + "\n", true}, {hit + "\n" + hit, false}, {hit + "\n{", false}, {other, false}, {"[" + hit + "]", true}, {hit + "\nnull", false}} {
		if err := os.WriteFile(name, []byte(tc.raw), 0600); err != nil {
			t.Fatal(err)
		}
		if g.deleted(name) != tc.ok {
			t.Fatal("incorrect JSON Lines retirement proof handling")
		}
	}
}
