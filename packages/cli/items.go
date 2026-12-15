package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

type linkInfo struct {
	Mode string `json:"mode"`
	Role string `json:"role"`
}

func (l linkInfo) String() string {
	if l.Mode == "organisation" {
		return "anyone at the organisation with the link (" + l.Role + ")"
	}
	return "restricted"
}

type item struct {
	ID               string   `json:"id"`
	Title            string   `json:"title"`
	Kind             string   `json:"kind"`
	URL              string   `json:"url"`
	Role             string   `json:"role"`
	DataClass        string   `json:"data_class"`
	CurrentVersionID string   `json:"current_version_id"`
	Link             linkInfo `json:"link"`
	Comments         *struct {
		Threads     int `json:"threads"`
		OpenThreads int `json:"open_threads"`
	} `json:"comments"`
}

type itemVersion struct {
	ID        string `json:"id"`
	Number    int    `json:"number"`
	Message   string `json:"message"`
	CreatedAt string `json:"created_at"`
	Size      *int64 `json:"size"`
}

type slackPostInfo struct {
	Posted   bool   `json:"posted"`
	Channel  string `json:"channel"`
	TS       string `json:"ts"`
	Recorded *bool  `json:"recorded"`
	Message  string `json:"message"`
	Reason   string `json:"reason"`
}

func (s slackPostInfo) recordingFailed() bool { return s.Recorded != nil && !*s.Recorded }

func upload(path string, fields map[string]string) (payload, error) {
	file, err := os.Open(path)
	if err != nil {
		return payload{}, err
	}
	defer file.Close()
	var buf bytes.Buffer
	form := multipart.NewWriter(&buf)
	for name, value := range fields {
		if err := form.WriteField(name, value); err != nil {
			return payload{}, err
		}
	}
	filename := strings.NewReplacer("\r", "%0D", "\n", "%0A").Replace(filepath.Base(path))
	part, err := form.CreateFormFile("file", filename)
	if err != nil {
		return payload{}, err
	}
	if _, err := io.Copy(part, file); err != nil {
		return payload{}, err
	}
	if err := form.Close(); err != nil {
		return payload{}, err
	}
	return payload{bytes.NewReader(buf.Bytes()), form.FormDataContentType()}, nil
}

func (c *cli) publish(args []string) error {
	o, err := parse(args, "title kind message data-class share-with* share-org slack-channel capability* json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("publish takes exactly one file")
	}
	path := o.args[0]
	ext := filepath.Ext(path)
	kinds := map[string]string{".htm": "html", ".html": "html", ".pdf": "pdf", ".docx": "docx", ".xlsx": "xlsx"}
	kind := o.fallback("kind", kinds[strings.ToLower(ext)])
	if kind == "" {
		return usageError("cannot tell the kind from the extension; pass --kind html|pdf|docx|xlsx")
	}
	if !slices.Contains([]string{"html", "pdf", "docx", "xlsx"}, kind) {
		return usageError("--kind must be html, pdf, docx or xlsx")
	}
	dataClass := o.get("data-class")
	if dataClass != "" && !slices.Contains([]string{"working", "confidential", "customer"}, dataClass) {
		return usageError("--data-class must be working, confidential, or customer (customer requires server-side enablement)")
	}
	people, err := grants(o.flags["share-with"], "--share-with")
	if err != nil {
		return err
	}
	sharing := map[string]any{}
	if len(people) != 0 {
		sharing["people"] = people
	}
	if role := o.get("share-org"); role != "" {
		if !validRole(role) {
			return usageError("--share-org role must be viewer, commenter or editor")
		}
		sharing["organisation"] = role
	}
	o.addFields(sharing, "slack-channel=slack_channel")
	if _, err := c.credentials(); err != nil {
		return err
	}
	fields := map[string]string{
		"kind":  kind,
		"title": o.fallback("title", strings.TrimSuffix(filepath.Base(path), ext)),
	}
	if o.has("message") {
		fields["message"] = o.get("message")
	}
	if dataClass != "" {
		fields["data_class"] = dataClass
	}
	if len(sharing) != 0 {
		fields["share"] = string(jsonBytes(sharing))
	}
	if o.has("capability") {
		fields["capabilities"] = string(jsonBytes(o.flags["capability"]))
	}
	body, err := upload(path, fields)
	if err != nil {
		return fmt.Errorf("cannot read %s: %w", path, err)
	}
	res, err := apiJSON[struct {
		Item    item           `json:"item"`
		Version itemVersion    `json:"version"`
		URL     string         `json:"url"`
		Slack   *slackPostInfo `json:"slack"`
	}](c, "POST", "/api/items", body)
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	i := res.value.Item
	shared := ""
	if len(people) != 0 {
		emails := make([]string, 0, len(people))
		for _, person := range people {
			emails = append(emails, person.Email)
		}
		shared = "; shared with " + strings.Join(emails, ", ")
	}
	c.note("Published \"%s\" (%s, version %d, %s); link: %s%s\n", i.Title, i.Kind, res.value.Version.Number, i.DataClass, i.Link, shared)
	if s := res.value.Slack; s != nil {
		switch {
		case s.Posted && s.recordingFailed():
			c.note("Posted to Slack channel %s (ts %s), but the hub could not record the post: new comments will not be sent to its thread. Do not post it again.\n", s.Channel, s.TS)
		case s.Posted:
			c.note("Posted to Slack channel %s (ts %s)\n", s.Channel, s.TS)
		case s.Reason == "slack_unconfirmed":
			c.note("Not confirmed in Slack channel %s: %s (%s); the item is published.\n", s.Channel, s.Message, s.Reason)
		default:
			c.note("Not posted to Slack channel %s: %s (%s); the item is published. Retry with: nhub slack-post %s %s\n", s.Channel, s.Message, s.Reason, i.ID, s.Channel)
		}
	}
	c.out("%s\n", res.value.URL)
	return nil
}

func (c *cli) update(args []string) error {
	o, err := parse(args, "base-version message capability* no-capabilities! json!")
	if err != nil {
		return err
	}
	if len(o.args) != 2 {
		return usageError("update takes an item and a file")
	}
	if o.has("capability") && o.has("no-capabilities") {
		return usageError("give --capability or --no-capabilities, not both")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	if _, err := c.credentials(); err != nil {
		return err
	}
	fields := map[string]string{}
	if o.has("base-version") {
		fields["base_version"] = o.get("base-version")
	}
	if o.has("message") {
		fields["message"] = o.get("message")
	}
	if o.has("no-capabilities") {
		fields["capabilities"] = "[]"
	} else if o.has("capability") {
		fields["capabilities"] = string(jsonBytes(o.flags["capability"]))
	}
	body, err := upload(o.args[1], fields)
	if err != nil {
		return fmt.Errorf("cannot read %s: %w", o.args[1], err)
	}
	res, err := apiJSON[struct {
		Version itemVersion `json:"version"`
		URL     string      `json:"url"`
	}](c, "POST", itemPath(id)+"/versions", body)
	if err != nil {
		if failure, ok := err.(*apiError); ok && o.has("json") && failure.body != nil {
			c.printJSON(jsonBytes(map[string]json.RawMessage{"error": failure.body}))
		}
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
	} else {
		c.note("Added version %d (%s)\n", res.value.Version.Number, res.value.Version.ID)
		c.out("%s\n", res.value.URL)
	}
	return nil
}

func (c *cli) rename(args []string) error {
	o, err := parse(args, "json!")
	if err != nil {
		return err
	}
	if len(o.args) != 2 {
		return usageError("rename takes an item and a title")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	res, err := apiJSON[struct {
		Item item   `json:"item"`
		URL  string `json:"url"`
	}](c, "PATCH", itemPath(id), jsonBody(map[string]string{"title": o.args[1]}))
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	c.note("Renamed %s to \"%s\"\n", res.value.Item.ID, res.value.Item.Title)
	c.out("%s\n", res.value.URL)
	return nil
}

type itemResult struct {
	Item item `json:"item"`
}

func (c *cli) get(args []string) error {
	o, err := parse(args, "json! markdown! pdf! cover! version output force! no-wait!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("get takes one item")
	}
	mode := ""
	for _, flag := range []string{"markdown", "pdf", "cover"} {
		if o.has(flag) {
			if mode != "" {
				return usageError("choose at most one of --markdown, --pdf, or --cover")
			}
			mode = flag
		}
	}
	if o.has("version") && mode == "" {
		return usageError("--version goes with --markdown, --pdf, or --cover")
	}
	if o.has("no-wait") && mode == "" {
		return usageError("--no-wait goes with --markdown, --pdf, or --cover")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	switch mode {
	case "markdown":
		return c.getMarkdown(id, o)
	case "pdf", "cover":
		return c.getRendition(id, mode, o)
	}
	details, err := apiJSON[struct {
		Item json.RawMessage `json:"item"`
	}](c, "GET", itemPath(id), payload{})
	if err != nil {
		return err
	}
	versions, err := apiJSON[struct {
		Versions json.RawMessage `json:"versions"`
	}](c, "GET", itemPath(id)+"/versions", payload{})
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(jsonBytes(struct {
			Item     json.RawMessage `json:"item"`
			Versions json.RawMessage `json:"versions"`
		}{details.value.Item, versions.value.Versions}))
		return nil
	}
	var i item
	if err := json.Unmarshal(details.value.Item, &i); err != nil {
		return err
	}
	var vs []itemVersion
	if err := json.Unmarshal(versions.value.Versions, &vs); err != nil {
		return err
	}
	c.out("%s\n  id:          %s\n  kind:        %s\n  url:         %s\n  your role:   %s\n  link:        %s\n  data class:  %s\n",
		i.Title, i.ID, i.Kind, i.URL, i.Role, i.Link, i.DataClass)
	if i.Comments != nil {
		c.out("  comments:    %d threads, %d open (nhub comments %s)\n", i.Comments.Threads, i.Comments.OpenThreads, i.ID)
	}
	c.out("  versions:\n")
	for _, v := range vs {
		mark, size, message := " ", "?", ""
		if v.ID == i.CurrentVersionID {
			mark = "*"
		}
		if v.Size != nil {
			size = fmt.Sprint(*v.Size)
		}
		if v.Message != "" {
			message = "  " + v.Message
		}
		c.out("    %s %d  %s  %s  %s bytes%s\n", mark, v.Number, v.ID, v.CreatedAt, size, message)
	}
	return nil
}

func (c *cli) list(args []string) error {
	o, err := parse(args, "limit cursor json!")
	if err != nil {
		return err
	}
	if len(o.args) != 0 {
		return usageError("list takes no positional arguments")
	}
	return c.listItems("/api/items", "list", "No items", o.query("limit", "cursor"), o)
}

func (c *cli) search(args []string) error {
	o, err := parse(args, "kind data-class collection owner limit cursor json!")
	if err != nil {
		return err
	}
	if len(o.args) > 1 {
		return usageError("search takes at most one query argument")
	}
	q := o.query("kind", "data-class=data_class", "collection=collection_id", "owner", "limit", "cursor")
	if len(o.args) == 1 && strings.TrimSpace(o.args[0]) != "" {
		q.Set("q", strings.TrimSpace(o.args[0]))
	}
	return c.listItems("/api/search", "search", "No matching items", q, o)
}

func (c *cli) share(args []string) error {
	o, err := parse(args, "with* remove* org json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("share takes one item")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	people, err := grants(o.flags["with"], "--with")
	if err != nil {
		return err
	}
	body := map[string]any{}
	if len(people) != 0 {
		body["people"] = people
	}
	if o.has("remove") {
		body["remove_people"] = o.flags["remove"]
	}
	if o.has("org") {
		role := o.get("org")
		if role != "off" && !validRole(role) {
			return usageError("--org role must be viewer, commenter or editor")
		}
		body["organisation"] = role
	}
	if len(body) == 0 {
		return usageError("nothing to change: give --with, --remove or --org")
	}
	res, err := apiJSON[struct {
		Sharing struct {
			Link   linkInfo `json:"link"`
			Grants []struct {
				Principal struct {
					ID    string  `json:"id"`
					Email *string `json:"email"`
					Name  *string `json:"name"`
				} `json:"principal"`
				Role string `json:"role"`
			} `json:"grants"`
		} `json:"sharing"`
	}](c, "POST", itemPath(id)+"/share", jsonBody(body))
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	c.out("link: %s\n", res.value.Sharing.Link)
	for _, g := range res.value.Sharing.Grants {
		name := g.Principal.ID
		if g.Principal.Email != nil {
			name = *g.Principal.Email
		} else if g.Principal.Name != nil {
			name = *g.Principal.Name
		}
		c.out("%s\t%s\n", name, g.Role)
	}
	if len(res.value.Sharing.Grants) == 0 {
		c.out("(no people)\n")
	}
	return nil
}

func (c *cli) slackPost(args []string) error {
	o, err := parse(args, "json!")
	if err != nil {
		return err
	}
	if len(o.args) != 2 {
		return usageError("slack-post takes an item and a Slack channel id")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	res, err := apiJSON[struct {
		Slack slackPostInfo `json:"slack"`
	}](c, "POST", itemPath(id)+"/slack-posts", jsonBody(map[string]string{"channel": o.args[1]}))
	if failure, ok := err.(*apiError); ok && failure.status == 404 {
		return fmt.Errorf("not found: no item you can open with that id, or Slack is not configured on this hub (%s, HTTP 404)", failure.code)
	}
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	s := res.value.Slack
	c.out("%s posted to Slack channel %s (ts %s)\n", id, s.Channel, s.TS)
	if s.recordingFailed() {
		message := s.Message
		if message == "" {
			message = "The hub could not record the post. Do not post it again."
		}
		c.note("%s\n", message)
	}
	return nil
}

func (c *cli) listItems(path, command, empty string, q url.Values, o options) error {
	if err := o.limit(); err != nil {
		return err
	}
	res, err := apiJSON[struct {
		Items      []item `json:"items"`
		NextCursor string `json:"next_cursor"`
	}](c, "GET", withQuery(path, q), payload{})
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	for _, i := range res.value.Items {
		c.out("%s\t%s\t%s\t%s\t%s\n", i.ID, i.Kind, i.Role, i.Title, i.URL)
	}
	if len(res.value.Items) == 0 {
		c.note("%s\n", empty)
	}
	if res.value.NextCursor != "" {
		c.note("More: nhub %s --cursor %s\n", command, res.value.NextCursor)
	}
	return nil
}
