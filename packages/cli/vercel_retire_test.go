package main

import (
	"encoding/json"
	"testing"
)

func TestVercelRetireInventory(t *testing.T) {
	b := []byte("private test sample")
	hash := vcSHA(b)
	key := "org_abc/sha256/" + hash[:2] + "/" + hash[2:4] + "/" + hash
	data := []vcBlob{{Key: key, SHA256: hash, Size: int64(len(b)), Data: b}}
	for _, tc := range []struct {
		keys        []string
		partial, ok bool
	}{
		{[]string{key}, false, true}, {[]string{}, false, false}, {[]string{}, true, true},
		{nil, true, false}, {[]string{key, key}, true, false}, {[]string{"other"}, true, false}, {[]string{"other", key}, false, false},
	} {
		raw, _ := json.Marshal(tc.keys)
		if _, e := vcRetireInventory(raw, data, tc.partial); (e == nil) != tc.ok {
			t.Fatal("unexpected deletion eligibility", tc.keys, e)
		}
	}
	data[0].Data = []byte("changed")
	if _, e := vcRetireInventory([]byte("[]"), data, true); e == nil {
		t.Fatal("accepted a damaged source archive")
	}
}
