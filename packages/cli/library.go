package main

import (
	"fmt"
	"strings"
)

type collection struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	ItemCount   int    `json:"item_count"`
}

func (c *cli) collections(args []string) error {
	sub := "list"
	if len(args) != 0 {
		sub, args = args[0], args[1:]
	}
	switch sub {
	case "list":
		return c.listCollections(args)
	case "create":
		return c.createCollection(args)
	case "tag":
		return c.tagCollections(args)
	default:
		return usageError("collections subcommand must be list, create, or tag")
	}
}

func (c *cli) listCollections(args []string) error {
	o, err := parse(args, "json!")
	if err != nil {
		return err
	}
	if len(o.args) != 0 {
		return usageError("collections list takes no arguments")
	}
	res, err := apiJSON[struct {
		Collections []collection `json:"collections"`
	}](c, "GET", "/api/collections", payload{})
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	for _, col := range res.value.Collections {
		description := ""
		if col.Description != "" {
			description = "\t" + col.Description
		}
		c.out("%s\t%d\t%s%s\n", col.ID, col.ItemCount, col.Name, description)
	}
	if len(res.value.Collections) == 0 {
		c.note("No collections\n")
	}
	return nil
}

func (c *cli) createCollection(args []string) error {
	o, err := parse(args, "description json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 || strings.TrimSpace(o.args[0]) == "" {
		return usageError("collections create takes one name")
	}
	body := map[string]any{"name": strings.TrimSpace(o.args[0])}
	o.addFields(body, "description")
	res, err := apiJSON[struct {
		Collection collection `json:"collection"`
	}](c, "POST", "/api/collections", jsonBody(body))
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
	} else {
		c.out("%s\t%s\n", res.value.Collection.ID, res.value.Collection.Name)
	}
	return nil
}

func (c *cli) tagCollections(args []string) error {
	o, err := parse(args, "add* remove* json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("collections tag takes one item id or URL")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	body := map[string][]string{}
	for _, flag := range []string{"add", "remove"} {
		if o.has(flag) {
			body[flag] = o.flags[flag]
		}
	}
	if len(body) == 0 {
		return usageError("pass at least one --add or --remove collection id")
	}
	res, err := apiJSON[struct {
		ItemID      string       `json:"item_id"`
		Collections []collection `json:"collections"`
	}](c, "PUT", itemPath(id)+"/collections", jsonBody(body))
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	colNames := make([]string, 0, len(res.value.Collections))
	for _, col := range res.value.Collections {
		colNames = append(colNames, fmt.Sprintf("%s (%s)", col.Name, col.ID))
	}
	names := strings.Join(colNames, ", ")
	if names == "" {
		names = "(none)"
	}
	c.out("%s\t%s\n", res.value.ItemID, names)
	return nil
}

type approval struct {
	ID            string   `json:"id"`
	VersionNumber int      `json:"version_number"`
	Outdated      bool     `json:"outdated"`
	Status        string   `json:"status"`
	Note          string   `json:"note"`
	Reviewer      identity `json:"reviewer"`
}

func (c *cli) approvals(args []string) error {
	if len(args) != 0 {
		switch args[0] {
		case "request":
			return c.requestApproval(args[1:])
		case "list":
			args = args[1:]
		}
	}
	o, err := parse(args, "version json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("approvals takes <item> [--version <ver_id>] [--json]")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	res, err := apiJSON[struct {
		Approvals []approval `json:"approvals"`
	}](c, "GET", withQuery(itemPath(id)+"/approvals", o.query("version=version_id")), payload{})
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	if len(res.value.Approvals) == 0 {
		c.note("No approvals\n")
	}
	for _, a := range res.value.Approvals {
		outdated, note := "", ""
		if a.Outdated {
			outdated = " (outdated)"
		}
		if a.Note != "" {
			note = "\t" + c.clean(lineBreak.ReplaceAllString(a.Note, " "))
		}
		c.out("%s\tv%d%s\t%s\t%s%s\n", a.ID, a.VersionNumber, outdated, a.Status, c.clean(a.Reviewer.Email), note)
	}
	return nil
}

func (c *cli) requestApproval(args []string) error {
	o, err := parse(args, "reviewer version json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("approvals request takes <item> --reviewer <email>")
	}
	reviewer := strings.TrimSpace(o.get("reviewer"))
	if reviewer == "" {
		return usageError("approvals request requires --reviewer <email>")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	body := map[string]any{"email": reviewer}
	if v := o.get("version"); v != "" {
		body["version_id"] = v
	}
	res, err := apiJSON[struct {
		Approval approval `json:"approval"`
	}](c, "POST", itemPath(id)+"/approvals", jsonBody(body))
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
	} else {
		a := res.value.Approval
		c.out("Requested approval from %s on version %d (%s)\n", a.Reviewer.Email, a.VersionNumber, a.ID)
	}
	return nil
}

func shellQuoteArg(s string) string {
	if s == "" {
		return "''"
	}
	safe := true
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') ||
			ch == '-' || ch == '_' || ch == '.' || ch == ':' || ch == '/' || ch == '+' || ch == '@') {
			safe = false
			break
		}
	}
	if safe {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
