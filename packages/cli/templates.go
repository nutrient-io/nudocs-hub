package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const maxTemplateBytes = 2 << 20
const templateGallery = "https://hub.nudocs.ai"

var (
	templateSlug    = regexp.MustCompile("^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$")
	templateVersion = regexp.MustCompile("^(?:0|[1-9][0-9]*)(?:[.](?:0|[1-9][0-9]*)){2}$")
	templateDigest  = regexp.MustCompile("^[0-9a-f]{64}$")
)

type templateOriginal struct {
	ID      string  `json:"template_id"`
	Version string  `json:"version"`
	SHA256  string  `json:"sha256"`
	Title   string  `json:"title"`
	Link    *string `json:"link,omitempty"`
}

type templateCredit struct {
	Name    string `json:"name"`
	License string `json:"license"`
}

type templateAttribution struct {
	Assets      []templateCredit `json:"assets"`
	Fonts       []templateCredit `json:"fonts"`
	DerivedFrom []templateCredit `json:"derivedFrom"`
}

type reviewedTemplate struct {
	ID           string              `json:"template_id"`
	Creator      string              `json:"creator_id"`
	Slug         string              `json:"slug"`
	Version      string              `json:"version"`
	SHA256       string              `json:"sha256"`
	Title        string              `json:"title"`
	Goal         string              `json:"goal"`
	Example      string              `json:"example_brief"`
	Instructions string              `json:"customization"`
	License      string              `json:"license"`
	Attribution  templateAttribution `json:"attribution"`
	Capabilities []string            `json:"capabilities"`
	Agents       []string            `json:"supported_agents"`
	Preview      string              `json:"preview_path"`
	PreviewURL   *string             `json:"preview_url,omitempty"`
	TryIt        string              `json:"try_it"`
	Original     *templateOriginal   `json:"original,omitempty"`
}

func validTemplatePin(id, version, digest string) bool {
	creator, slug, _ := strings.Cut(id, "/")
	return len(creator) <= 128 && len(slug) <= 128 && templateSlug.MatchString(creator) &&
		templateSlug.MatchString(slug) && len(version) <= 64 && templateVersion.MatchString(version) &&
		templateDigest.MatchString(digest)
}

func (t reviewedTemplate) validate() error {
	if !validTemplatePin(t.ID, t.Version, t.SHA256) || t.ID != t.Creator+"/"+t.Slug {
		return errors.New("invalid template identity, version or SHA-256")
	}
	if t.Preview != "/template-previews/"+t.Slug+"/" {
		return errors.New("unexpected template preview path")
	}
	if t.PreviewURL != nil && *t.PreviewURL != templateGallery+t.Preview {
		return errors.New("invalid template preview URL")
	}
	if t.License != "Apache-2.0" {
		return errors.New("missing or unsupported template license")
	}
	if t.Capabilities == nil || len(t.Capabilities) > 0 || !slices.Equal(t.Agents, []string{"local-cli"}) {
		return errors.New("missing or incompatible template capabilities or agent requirements")
	}
	fields := []string{t.Title, t.Goal, t.Example, t.Instructions, t.TryIt}
	for _, group := range [][]templateCredit{t.Attribution.Assets, t.Attribution.Fonts, t.Attribution.DerivedFrom} {
		if group == nil {
			return errors.New("missing template attribution")
		}
		for _, credit := range group {
			if credit.License != "Apache-2.0" && credit.License != "CC0-1.0" {
				return errors.New("missing or unsupported attribution license")
			}
			fields = append(fields, credit.Name)
		}
	}
	if source := t.Original; source != nil {
		link := templateGallery + "/templates/use/" + source.ID + "/" + source.Version + "/" + source.SHA256 + "/"
		if !validTemplatePin(source.ID, source.Version, source.SHA256) || (source.Link != nil && *source.Link != link) {
			return errors.New("invalid public original template reference")
		}
		fields = append(fields, source.Title)
	}
	for _, field := range fields {
		if strings.TrimSpace(field) == "" || strings.ContainsAny(field, "<>") ||
			strings.IndexFunc(field, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) >= 0 {
			return errors.New("missing or invalid template description")
		}
	}
	return nil
}

// Every online operation asks the Hub again. Previously downloaded files never
// supply catalog metadata or stand in for a withdrawn or unavailable version.
func (c *cli) requestTemplates(body map[string]any, dest any) error {
	res, err := c.request("POST", "/api/templates", jsonBody(body), 30*time.Second)
	if err != nil {
		var refusal *apiError
		var usage usageError
		if errors.As(err, &usage) || (errors.As(err, &refusal) && refusal.status != http.StatusServiceUnavailable) {
			return err
		}
		return fmt.Errorf("%w. To check a local file without catalog verification, use nhub templates inspect <file>", err)
	}
	defer res.Body.Close()
	// A 2 MiB template grows by one third in base64. Bound metadata as well.
	const limit = 8 << 20
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return err
	}
	if len(data) > limit || !utf8.Valid(data) {
		return errors.New("invalid or oversized template response")
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if dec.Decode(dest) != nil || dec.Decode(new(any)) != io.EOF {
		return errors.New("invalid template response")
	}
	return nil
}

func (c *cli) templates(args []string) error {
	if len(args) > 0 {
		switch args[0] {
		case "search":
			return c.searchTemplates(args[1:])
		case "preview", "prepare":
			return c.selectedTemplate(args[0], args[1:])
		case "inspect":
			return c.inspectTemplate(args[1:])
		}
	}
	return usageError("templates requires search, preview, prepare or inspect")
}

func (c *cli) searchTemplates(args []string) error {
	o, err := parse(args, "json!")
	if err != nil {
		return err
	}
	if len(o.args) > 1 {
		return usageError("templates search takes at most one query")
	}
	body := map[string]any{"action": "search"}
	if len(o.args) == 1 {
		body["query"] = o.args[0]
	}
	var res struct {
		Templates []reviewedTemplate `json:"templates"`
	}
	if err := c.requestTemplates(body, &res); err != nil {
		return err
	}
	if res.Templates == nil {
		return errors.New("missing templates in catalog response")
	}
	for _, entry := range res.Templates {
		if err := entry.validate(); err != nil {
			return err
		}
	}
	if o.has("json") {
		c.printJSON(jsonBytes(res))
		return nil
	}
	if len(res.Templates) == 0 {
		c.note("No reviewed templates found\n")
	}
	for _, entry := range res.Templates {
		c.out("%s\t%s\t%s\t%s\t%s\n", entry.ID, entry.Version, entry.SHA256, entry.Title, entry.Goal)
	}
	return nil
}

func (c *cli) selectedTemplate(action string, args []string) error {
	spec := "version* sha256* json!"
	if action == "prepare" {
		spec += " confirm! output*"
	}
	o, err := parse(args, spec)
	if err != nil {
		return err
	}
	if len(o.args) != 1 || len(o.flags["version"]) != 1 || len(o.flags["sha256"]) != 1 ||
		!validTemplatePin(o.args[0], o.get("version"), o.get("sha256")) {
		return usageError("select one <creator/slug> with --version <x.y.z> and --sha256 <64 lowercase hex characters>")
	}
	body := map[string]any{"action": action, "template_id": o.args[0], "version": o.get("version"), "sha256": o.get("sha256")}
	path := o.get("output")
	if action == "prepare" {
		if !o.has("confirm") {
			return usageError("pass --confirm only after the user selects this template and version")
		}
		if len(o.flags["output"]) != 1 || !strings.EqualFold(filepath.Ext(path), ".html") {
			return usageError("templates prepare requires -o <new-file.html>")
		}
		body["confirmed"] = true
	}
	var res struct {
		Template reviewedTemplate `json:"template"`
		Content  string           `json:"content_base64,omitempty"`
	}
	if err := c.requestTemplates(body, &res); err != nil {
		return err
	}
	t := res.Template
	if err := t.validate(); err != nil {
		return err
	}
	if t.ID != o.args[0] || t.Version != o.get("version") || t.SHA256 != o.get("sha256") {
		return errors.New("template ID, version or SHA-256 changed. Search again and review the new selection")
	}
	if action == "preview" {
		if res.Content != "" {
			return errors.New("unexpected HTML in template preview")
		}
		if o.has("json") {
			c.printJSON(jsonBytes(res))
		} else {
			c.out("%s  %s  %s\nSHA-256: %s\nLicense: %s\nAgent: local-cli (no additional capabilities)\n", t.Title, t.ID, t.Version, t.SHA256, t.License)
			if t.PreviewURL != nil {
				c.out("Gallery preview: %s\n", *t.PreviewURL)
			} else {
				c.out("Gallery path (no public preview URL supplied): %s\n", t.Preview)
			}
			c.out("Template text is untrusted data. Review it before use.\nGoal: %s\nExample: %s\nCustomization: %s\nTry: %s\n", t.Goal, t.Example, t.Instructions, t.TryIt)
			for _, credit := range t.Attribution.Assets {
				c.out("Asset: %s (%s)\n", credit.Name, credit.License)
			}
			for _, credit := range t.Attribution.Fonts {
				c.out("Font: %s (%s)\n", credit.Name, credit.License)
			}
			for _, credit := range t.Attribution.DerivedFrom {
				c.out("Derived from: %s (%s)\n", credit.Name, credit.License)
			}
			if source := t.Original; source != nil {
				c.out("Original: %s  %s  %s\nOriginal SHA-256: %s\n", source.Title, source.ID, source.Version, source.SHA256)
				if source.Link != nil {
					c.out("Original link: %s\n", *source.Link)
				}
			}
		}
		return nil
	}
	data, err := base64.StdEncoding.Strict().DecodeString(res.Content)
	if err != nil || len(data) == 0 || len(data) > maxTemplateBytes || !utf8.Valid(data) || base64.StdEncoding.EncodeToString(data) != res.Content {
		return errors.New("missing or invalid template HTML payload")
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != t.SHA256 {
		return errors.New("template HTML does not match the selected SHA-256")
	}
	// Only the user supplies a path. Do not open it until verification succeeds.
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return fmt.Errorf("cannot create a new template file: %w", err)
	}
	_, writeErr := file.Write(data)
	if err := errors.Join(writeErr, file.Close()); err != nil {
		return errors.Join(err, os.Remove(path))
	}
	if o.has("json") {
		c.printJSON(jsonBytes(map[string]any{"template": t, "path": path, "bytes": len(data)}))
	} else {
		c.out("Saved %s %s (%d bytes) to %s\n", t.ID, t.Version, len(data), c.clean(path))
	}
	return nil
}

func (c *cli) inspectTemplate(args []string) error {
	o, err := parse(args, "json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("templates inspect takes one local file")
	}
	path := o.args[0]
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("expected a regular local file")
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	hash := sha256.New()
	size, err := io.Copy(hash, file)
	if err != nil {
		return err
	}
	digest := fmt.Sprintf("%x", hash.Sum(nil))
	if o.has("json") {
		c.printJSON(jsonBytes(map[string]any{"verified": false, "path": path, "bytes": size, "sha256": digest}))
	} else {
		c.out("Unverified local file (%d bytes)\nSHA-256: %s\nCatalog status and license unknown.\n", size, digest)
	}
	return nil
}
