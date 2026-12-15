package main

import (
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

type options struct {
	args  []string
	flags map[string][]string
}

// Options may appear before or after positional arguments. A trailing ! marks a
// switch and * marks a repeatable option.
func parse(args []string, spec string) (options, error) {
	definitions := map[string]byte{}
	for _, entry := range strings.Fields(spec) {
		name := strings.TrimRight(entry, "!*")
		definitions[name] = entry[len(entry)-1]
	}
	o := options{flags: map[string][]string{}}
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			o.args = append(o.args, args[i+1:]...)
			break
		}
		if arg == "-" || !strings.HasPrefix(arg, "-") {
			o.args = append(o.args, arg)
			continue
		}
		name, value, inline := strings.Cut(strings.TrimPrefix(arg, "--"), "=")
		switch {
		case strings.HasPrefix(arg, "--"):
		case arg == "-m" && definitions["message"] != 0:
			name = "message"
		case strings.HasPrefix(arg, "-o") && definitions["output"] != 0:
			name = "output"
			value = arg[2:]
			inline = value != "" // Node accepts -opath, and -o=path has value =path.
		default:
			return o, usageError(fmt.Sprintf("unknown option '%s'", strings.SplitN(arg, "=", 2)[0]))
		}
		kind, known := definitions[name]
		if !known {
			return o, usageError(fmt.Sprintf("unknown option '--%s'", name))
		}
		if kind == '!' {
			if inline {
				return o, usageError(fmt.Sprintf("--%s does not take a value", name))
			}
		} else if !inline {
			if i+1 == len(args) || (args[i+1] != "-" && strings.HasPrefix(args[i+1], "-")) {
				return o, usageError(fmt.Sprintf("--%s requires a value", name))
			}
			i++
			value = args[i]
		}
		if kind != '*' {
			o.flags[name] = nil
		}
		o.flags[name] = append(o.flags[name], value)
	}
	return o, nil
}

func (o options) has(name string) bool { return len(o.flags[name]) != 0 }

func (o options) get(name string) string {
	if values := o.flags[name]; len(values) != 0 {
		return values[len(values)-1]
	}
	return ""
}

func (o options) fallback(name, fallback string) string {
	if o.has(name) {
		return o.get(name)
	}
	return fallback
}

func (o options) limit() error {
	if o.has("limit") && !limitPattern.MatchString(o.get("limit")) {
		return usageError("--limit must be a number from 1 to 100")
	}
	return nil
}

func (o options) query(names ...string) url.Values {
	q := make(url.Values)
	for _, field := range names {
		name, key, found := strings.Cut(field, "=")
		if !found {
			key = name
		}
		if o.has(name) {
			q.Set(key, o.get(name))
		}
	}
	return q
}

func (o options) addFields(body map[string]any, names ...string) {
	for _, field := range names {
		name, key, found := strings.Cut(field, "=")
		if !found {
			key = name
		}
		if o.has(name) {
			body[key] = o.get(name)
		}
	}
}

var (
	itemPattern     = regexp.MustCompile(`(?i)^(?:[0-7][0-9A-HJKMNP-TV-Z]{25}|itm_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`)
	itemPathPattern = regexp.MustCompile(`/i/([^/?#]+)`)
	threadPattern   = regexp.MustCompile(`(?i)^(?:[0-7][0-9A-HJKMNP-TV-Z]{25}|thr_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$`)
	limitPattern    = regexp.MustCompile(`^[0-9]{1,3}$`)
	emailPattern    = regexp.MustCompile(`^[^\s@:]+@[^\s@:]+$`)
)

func itemID(ref string) (string, error) {
	id := strings.TrimSpace(ref)
	if match := itemPathPattern.FindStringSubmatch(id); match != nil {
		id, _ = url.PathUnescape(match[1])
	}
	if !itemPattern.MatchString(id) {
		return "", usageError("expected an item ULID or item URL")
	}
	return id, nil
}

func threadID(ref string) (string, error) {
	id := strings.TrimSpace(ref)
	if !threadPattern.MatchString(id) {
		return "", usageError("expected a thread ULID")
	}
	return id, nil
}

func itemPath(id string) string { return "/api/items/" + id }

// Escape each path parameter as one segment, including reserved delimiters.
func segment(s string) string { return strings.ReplaceAll(url.QueryEscape(s), "+", "%20") }

func withQuery(path string, q url.Values) string {
	if len(q) == 0 {
		return path
	}
	return path + "?" + q.Encode()
}

func validRole(role string) bool {
	return slices.Contains([]string{"viewer", "commenter", "editor"}, role)
}

type personGrant struct {
	Email string `json:"email"`
	Role  string `json:"role"`
}

func grants(values []string, flag string) ([]personGrant, error) {
	result := make([]personGrant, 0, len(values))
	for _, v := range values {
		email, role := v, "viewer"
		if i := strings.LastIndex(v, ":"); i > 0 {
			email, role = v[:i], v[i+1:]
		}
		if !emailPattern.MatchString(email) {
			return nil, usageError(flag + " needs an email address")
		}
		if !validRole(role) {
			return nil, usageError(flag + " role must be viewer, commenter or editor")
		}
		result = append(result, personGrant{email, role})
	}
	return result, nil
}
