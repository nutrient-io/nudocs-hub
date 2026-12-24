package main

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
)

var vcUnaccounted = errors.New("private Blob inventory changed or contains data absent from the verified archive. Deletion withheld")

func vcRetireInventory(raw []byte, objects []vcBlob, partial bool) ([]string, error) {
	var keys []string
	if json.Unmarshal(raw, &keys) != nil || keys == nil || len(keys) > len(objects) || !partial && len(keys) != len(objects) {
		return nil, vcUnaccounted
	}
	known := map[string]bool{}
	for _, b := range objects {
		if !b.valid() || int64(len(b.Data)) != b.Size || vcSHA(b.Data) != b.SHA256 || known[b.Key] {
			return nil, vcUnaccounted
		}
		known[b.Key] = true
	}
	for _, k := range keys {
		if !known[k] {
			return nil, vcUnaccounted
		}
		delete(known, k)
	}
	return keys, nil
}

// Never issue a bulk empty-store operation. Require the exact verified
// inventory, recheck each content hash, and delete with an ETag condition.
func vcRetireObjects(ctx context.Context, d vercelData, a *vcArchive, apply, partial bool) error {
	raw, err := d.blob(ctx, nil, "list")
	if err != nil {
		return err
	}
	keys, err := vcRetireInventory(raw, a.Objects, partial)
	if err != nil {
		return err
	}
	for _, key := range keys {
		b, err := d.blob(ctx, nil, "get", key)
		if err != nil || !slices.ContainsFunc(a.Objects, func(o vcBlob) bool { return o.Key == key && o.SHA256 == vcSHA(b) && o.Size == int64(len(b)) }) {
			return vcUnaccounted
		}
	}
	if !apply {
		return nil
	}
	for _, key := range keys {
		if _, err = d.blob(ctx, nil, "retire-object", key); err != nil {
			return err
		}
	}
	raw, err = d.blob(ctx, nil, "list")
	if err != nil {
		return err
	}
	_, err = vcRetireInventory(raw, nil, false)
	return err
}
