package main

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
)

type stateEntry struct {
	Key     string          `json:"key"`
	Value   json.RawMessage `json:"value"`
	Version int64           `json:"version"`
	Deleted bool            `json:"deleted"`
}

var versionNumber = regexp.MustCompile(`^[0-9]+$`)

func (c *cli) state(args []string) error {
	if len(args) == 0 {
		return usageError("state requires a subcommand: list, get, set, or delete")
	}
	switch args[0] {
	case "list":
		return c.listState(args[1:])
	case "get", "set", "delete":
		return c.stateKey(args[0], args[1:])
	default:
		return usageError("state requires a subcommand: list, get, set, or delete")
	}
}

func (c *cli) listState(args []string) error {
	o, err := parse(args, "prefix limit cursor json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("state list takes one item")
	}
	if err := o.limit(); err != nil {
		return err
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	res, err := apiJSON[struct {
		Entries    []stateEntry `json:"entries"`
		NextCursor string       `json:"next_cursor"`
	}](c, "GET", withQuery(itemPath(id)+"/state", o.query("prefix", "limit", "cursor")), payload{})
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	for _, entry := range res.value.Entries {
		c.out("%s\tv%d\t%s\n", entry.Key, entry.Version, compactStateValue(entry.Value))
	}
	if len(res.value.Entries) == 0 {
		c.note("No state entries\n")
	}
	if next := res.value.NextCursor; next != "" {
		c.note("More: nhub state list %s --cursor %s\n", id, next)
	}
	return nil
}

func (c *cli) stateKey(command string, args []string) error {
	spec := "json!"
	if command != "get" {
		spec += " if-version"
	}
	o, err := parse(args, spec)
	if err != nil {
		return err
	}
	count, usage := 2, "<item> <key>"
	if command == "set" {
		count, usage = 3, usage+" <json-value>"
	}
	if len(o.args) != count {
		return usageError("state " + command + " takes " + usage)
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	path := itemPath(id) + "/state/" + segment(o.args[1])
	ifVersion := o.get("if-version")
	if o.has("if-version") && !versionNumber.MatchString(ifVersion) {
		return usageError("--if-version must be a non-negative integer")
	}
	method := "GET"
	var body payload
	switch command {
	case "set":
		value := json.RawMessage(o.args[2])
		if !json.Valid(value) {
			return usageError("state set <json-value> must be valid JSON")
		}
		input := map[string]json.RawMessage{"value": value}
		if o.has("if-version") {
			// A JSON number cannot have leading zeros.
			digits := strings.TrimLeft(ifVersion, "0")
			if digits == "" {
				digits = "0"
			}
			input["if_version"] = json.RawMessage(digits)
		}
		method, body = "PUT", jsonBody(input)
	case "delete":
		method = "DELETE"
		path = withQuery(path, o.query("if-version=if_version"))
	}
	res, err := apiJSON[stateEntry](c, method, path, body)
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	entry := res.value
	switch command {
	case "get":
		c.out("%s\n", compactStateValue(entry.Value))
		c.note("v%d\n", entry.Version)
	case "set":
		c.out("%s\tv%d\n", entry.Key, entry.Version)
	case "delete":
		status := "not_set"
		if entry.Deleted {
			status = "deleted"
		}
		c.out("%s\t%s\n", entry.Key, status)
	}
	return nil
}

func compactStateValue(value json.RawMessage) string {
	var buf bytes.Buffer
	if json.Compact(&buf, value) != nil {
		return "undefined"
	}
	return buf.String()
}

func (c *cli) files(args []string) error {
	if len(args) != 0 {
		switch args[0] {
		case "list":
			return c.listFiles(args[1:])
		case "download":
			return c.downloadFile(args[1:])
		}
	}
	return usageError("files requires a subcommand: list or download")
}

func (c *cli) listFiles(args []string) error {
	o, err := parse(args, "limit cursor json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("files list takes one item")
	}
	if err := o.limit(); err != nil {
		return err
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	res, err := apiJSON[struct {
		Files []struct {
			ID        string `json:"id"`
			Size      int64  `json:"size"`
			MediaType string `json:"media_type"`
			Name      string `json:"name"`
		} `json:"files"`
		NextCursor string `json:"next_cursor"`
	}](c, "GET", withQuery(itemPath(id)+"/files", o.query("limit", "cursor")), payload{})
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	for _, f := range res.value.Files {
		c.out("%s\t%d\t%s\t%s\n", f.ID, f.Size, f.MediaType, f.Name)
	}
	if len(res.value.Files) == 0 {
		c.note("No stored files\n")
	}
	if next := res.value.NextCursor; next != "" {
		c.note("More: nhub files list %s --cursor %s\n", id, next)
	}
	return nil
}

func (c *cli) downloadFile(args []string) error {
	o, err := parse(args, "output force!")
	if err != nil {
		return err
	}
	if len(o.args) != 2 {
		return usageError("files download takes <item> <file_id>")
	}
	if o.get("output") == "" {
		return usageError("files download requires -o <path|->")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	fileID := o.args[1]
	res, err := c.request("GET", itemPath(id)+"/files/"+segment(fileID)+"/content", payload{}, 0)
	if err != nil {
		return err
	}
	return c.saveDownload(res, o, "", func(size int, target string) {
		c.note("Saved %d bytes (%s) to %s\n", size, fileID, target)
	})
}
