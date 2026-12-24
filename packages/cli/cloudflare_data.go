package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

func (p *cfInstall) r2(ctx context.Context, data []byte, args ...string) ([]byte, error) {
	if len(args) == 0 || p.Bucket != p.App || p.BucketCreated == "" {
		return nil, cfDrift
	}
	path := "/r2/buckets/" + p.Bucket + "/objects"
	if args[0] == "list" {
		keys := []string{}
		cursor := ""
		for i := 0; i <= vcMaxFiles; i++ {
			pagePath := path + "?per_page=1000"
			if cursor != "" {
				pagePath += "&cursor=" + url.QueryEscape(cursor)
			}
			resp, err := p.request(ctx, "GET", pagePath, nil, nil)
			if err != nil {
				return nil, err
			}
			var page struct {
				Success bool
				Result  []struct{ Key string }
				Info    struct {
					Cursor    string
					Truncated bool `json:"is_truncated"`
				} `json:"result_info"`
			}
			err = json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&page)
			resp.Body.Close()
			if err != nil || resp.StatusCode != 200 || !page.Success || page.Result == nil {
				return nil, fmt.Errorf("cannot verify R2 inventory (HTTP %d)", resp.StatusCode)
			}
			for _, item := range page.Result {
				if !flyBlobPath.MatchString(item.Key) || len(keys) >= vcMaxFiles {
					return nil, vcUnaccounted
				}
				keys = append(keys, item.Key)
			}
			if !page.Info.Truncated && page.Info.Cursor == "" {
				slices.Sort(keys)
				return json.Marshal(keys)
			}
			if page.Info.Cursor == "" || cursor == page.Info.Cursor {
				return nil, cfDrift
			}
			cursor = page.Info.Cursor
		}
		return nil, vcUnaccounted
	}
	if len(args) != 2 || !flyBlobPath.MatchString(args[1]) {
		return nil, vcInvalid
	}
	path += "/" + args[1]
	headers := http.Header{}
	var body io.Reader
	method := "GET"
	switch args[0] {
	case "get":
	case "put":
		if len(data) > vcMaxObject || !strings.HasSuffix(args[1], "/"+vcSHA(data)) {
			return nil, vcInvalid
		}
		headers.Set("If-None-Match", "*")
		headers.Set("Content-Type", "application/octet-stream")
		method = "PUT"
		body = bytes.NewReader(data)
	case "retire-object":
		b, e := p.request(ctx, "GET", path, nil, http.Header{"Accept-Encoding": {"identity"}})
		if e != nil {
			return nil, e
		}
		raw, e := io.ReadAll(io.LimitReader(b.Body, vcMaxObject+1))
		b.Body.Close()
		if e != nil || b.StatusCode != 200 || len(raw) > vcMaxObject || !strings.HasSuffix(args[1], "/"+vcSHA(raw)) || b.Header.Get("ETag") == "" || strings.HasPrefix(b.Header.Get("ETag"), "W/") {
			return nil, vcUnaccounted
		}
		headers.Set("If-Match", b.Header.Get("ETag"))
		method = "DELETE"
	default:
		return nil, vcInvalid
	}
	resp, e := p.request(ctx, method, path, body, headers)
	if e != nil {
		return nil, e
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return nil, fmt.Errorf("private R2 %s failed (HTTP %d)", method, resp.StatusCode)
	}
	raw, e := io.ReadAll(io.LimitReader(resp.Body, vcMaxObject+1))
	if e != nil || len(raw) > vcMaxObject {
		return nil, errors.New("R2 response incomplete or too large")
	}
	return raw, nil
}
