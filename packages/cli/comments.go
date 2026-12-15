package main

import (
	"fmt"
	"io"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/term"
)

type comment struct {
	Number    int64     `json:"number"`
	Body      string    `json:"body"`
	Deleted   bool      `json:"deleted"`
	Author    *identity `json:"author"`
	Agent     *identity `json:"agent"`
	CreatedAt string    `json:"created_at"`
}

type threadEvent struct {
	Number *int64    `json:"number"`
	At     string    `json:"at"`
	By     *identity `json:"by"`
	Agent  *identity `json:"agent"`
}

type commentThread struct {
	ID              string       `json:"id"`
	VersionNumber   int          `json:"version_number"`
	Outdated        bool         `json:"outdated"`
	Quote           string       `json:"quote"`
	Resolved        *threadEvent `json:"resolved"`
	Reopened        *threadEvent `json:"reopened"`
	Comments        []comment    `json:"comments"`
	OmittedComments int          `json:"omitted_comments"`
	MoreComments    int          `json:"more_comments"`
}

var lineBreak = regexp.MustCompile(`\s*\n\s*`)

func writer(person, agent *identity) string {
	switch {
	case person != nil && agent != nil:
		return person.Email + " via " + agent.Name
	case person != nil:
		return person.Email
	case agent != nil:
		return agent.Name
	default:
		return "unknown"
	}
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

func (c *cli) printThreads(threads []commentThread, itemID string) {
	var tape strings.Builder
	for i, t := range threads {
		if i != 0 {
			tape.WriteByte('\n')
		}
		state, outdated := "open", ""
		if r := t.Resolved; r != nil {
			who := r.By
			agent := r.Agent
			if who != nil {
				agent = nil
			}
			state = "resolved by " + c.clean(writer(who, agent))
		}
		if t.Outdated {
			outdated = " (outdated)"
		}
		fmt.Fprintf(&tape, "%s  %s  version %d%s\n", t.ID, state, t.VersionNumber, outdated)
		if t.Quote != "" {
			fmt.Fprintf(&tape, "  > %s\n", c.clean(lineBreak.ReplaceAllString(t.Quote, " ")))
		}
		if n := t.OmittedComments; n > 0 {
			fmt.Fprintf(&tape, "  (%d older comment%s not shown; the whole thread: nhub comments %s --thread %s)\n", n, plural(n), itemID, t.ID)
		}
		for _, comment := range t.Comments {
			fmt.Fprintf(&tape, "  #%d %s, %s:", comment.Number, c.clean(writer(comment.Author, comment.Agent)), comment.CreatedAt)
			if comment.Deleted {
				tape.WriteString(" (deleted)\n")
			} else {
				fmt.Fprintf(&tape, "\n      %s\n", strings.ReplaceAll(c.clean(comment.Body), "\n", "\n      "))
			}
		}
		if n := t.MoreComments; n > 0 {
			fmt.Fprintf(&tape, "  (%d newer comment%s on the next page: see More)\n", n, plural(n))
		}
		if r := t.Reopened; r != nil {
			number := ""
			if r.Number != nil {
				number = fmt.Sprintf("#%d ", *r.Number)
			}
			fmt.Fprintf(&tape, "  %sreopened by %s, %s, no reply yet\n", number, c.clean(writer(r.By, r.Agent)), r.At)
		}
	}
	if len(threads) == 0 {
		tape.WriteByte('\n')
	}
	c.out("%s", tape.String())
}

func (c *cli) comments(args []string) error {
	o, err := parse(args, "status thread limit cursor json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("comments takes one item")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	q := o.query("status", "limit", "cursor")
	thread := ""
	if o.has("thread") {
		thread, err = threadID(o.get("thread"))
		if err != nil {
			return err
		}
		q.Set("thread_id", thread)
	}
	status := o.get("status")
	if o.has("status") && !slices.Contains([]string{"open", "resolved", "all"}, status) {
		return usageError("--status must be open, resolved or all")
	}
	if err := o.limit(); err != nil {
		return err
	}
	res, err := apiJSON[struct {
		Threads    []commentThread `json:"threads"`
		NextCursor string          `json:"next_cursor"`
		CanComment bool            `json:"can_comment"`
	}](c, "GET", withQuery(itemPath(id)+"/comments", q), payload{})
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
		return nil
	}
	if len(res.value.Threads) != 0 {
		c.printThreads(res.value.Threads, id)
	} else {
		c.note("No comments\n")
	}
	if !res.value.CanComment {
		c.note("You can read these comments but not write them (needs commenter and a comment or publish token)\n")
	}
	if next := res.value.NextCursor; next != "" {
		keep := ""
		if status != "" {
			keep += " --status " + status
		}
		if thread != "" {
			keep += " --thread " + thread
		}
		c.note("More: nhub comments %s%s --cursor %s\n", id, keep, next)
	}
	return nil
}

func (c *cli) commentBody(o options) (string, error) {
	if o.has("body") {
		return o.get("body"), nil
	}
	if !term.IsTerminal(int(c.stdin.Fd())) {
		text, err := io.ReadAll(c.stdin)
		if err != nil {
			return "", err
		}
		if strings.TrimSpace(string(text)) != "" {
			return string(text), nil
		}
	}
	return "", usageError("give the comment with --body, or pipe it on stdin")
}

type commentResult struct {
	Thread  commentThread `json:"thread"`
	Comment comment       `json:"comment"`
}

func (c *cli) comment(args []string) error {
	o, err := parse(args, "body quote version json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("comment takes one item")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	text, err := c.commentBody(o)
	if err != nil {
		return err
	}
	body := map[string]any{"body": text}
	o.addFields(body, "quote", "version=version_id")
	res, err := apiJSON[commentResult](c, "POST", itemPath(id)+"/comments", jsonBody(body))
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
	} else {
		t := res.value.Thread
		c.note("Started thread %s on version %d (comment #%d)\n", t.ID, t.VersionNumber, res.value.Comment.Number)
		c.out("%s\n", t.ID)
	}
	return nil
}

func (c *cli) reply(args []string) error {
	o, err := parse(args, "body json!")
	if err != nil {
		return err
	}
	if len(o.args) != 2 {
		return usageError("reply takes an item and a thread")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	thread, err := threadID(o.args[1])
	if err != nil {
		return err
	}
	text, err := c.commentBody(o)
	if err != nil {
		return err
	}
	res, err := apiJSON[commentResult](c, "POST", itemPath(id)+"/comments/"+thread+"/replies", jsonBody(map[string]string{"body": text}))
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
	} else {
		c.note("Replied to %s (comment #%d)\n", res.value.Thread.ID, res.value.Comment.Number)
		c.out("%s\n", res.value.Thread.ID)
	}
	return nil
}

var (
	commentNumber = regexp.MustCompile(`^[0-9]{1,15}$`)
	waitSeconds   = regexp.MustCompile(`^[0-9]{1,2}$`)
)

func (c *cli) resolve(args []string) error { return c.setResolved(args, true) }
func (c *cli) reopen(args []string) error  { return c.setResolved(args, false) }

func (c *cli) setResolved(args []string, resolved bool) error {
	name, flags := "reopen", "json!"
	if resolved {
		name, flags = "resolve", "json! seen"
	}
	o, err := parse(args, flags)
	if err != nil {
		return err
	}
	if len(o.args) != 2 {
		return usageError(name + " takes an item and a thread")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	thread, err := threadID(o.args[1])
	if err != nil {
		return err
	}
	body := map[string]any{"resolved": resolved}
	if o.has("seen") {
		value := o.get("seen")
		seen, _ := strconv.ParseInt(value, 10, 64)
		if !commentNumber.MatchString(value) || seen < 1 {
			return usageError("--seen must be a comment number (an integer from 1)")
		}
		body["last_seen_comment"] = seen
	}
	res, err := apiJSON[commentResult](c, "PUT", itemPath(id)+"/comments/"+thread+"/resolved", jsonBody(body))
	if failure, ok := err.(*apiError); ok && failure.code == "thread_changed" {
		return fmt.Errorf("%s\nThe thread is still open. Read it: nhub comments %s --status open; then: nhub resolve %s %s --seen <the newest number you read>", failure, id, id, thread)
	}
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(res.raw)
	} else {
		state := "open"
		if res.value.Thread.Resolved != nil {
			state = "resolved"
		}
		c.out("%s %s\n", res.value.Thread.ID, state)
	}
	return nil
}

// Allow time for the request and response on top of the server's wait.
const waitMargin = 15 * time.Second

func (c *cli) wait(args []string) error {
	o, err := parse(args, "since timeout json!")
	if err != nil {
		return err
	}
	if len(o.args) != 1 {
		return usageError("wait takes one item")
	}
	id, err := itemID(o.args[0])
	if err != nil {
		return err
	}
	value := o.fallback("timeout", "30")
	timeout, _ := strconv.Atoi(value)
	if !waitSeconds.MatchString(value) || timeout < 1 || timeout > 50 {
		return usageError("--timeout must be a number of seconds from 1 to 50")
	}
	q := url.Values{"timeout_seconds": {strconv.Itoa(timeout)}}
	if since := o.get("since"); since != "" {
		q.Set("since", since)
	}
	res, err := timedJSON[struct {
		Feedback       []commentThread `json:"feedback"`
		OmittedThreads int             `json:"omitted_threads"`
		TimedOut       bool            `json:"timed_out"`
		WaitCursor     string          `json:"wait_cursor"`
	}](c, "GET", withQuery(itemPath(id)+"/comments/wait", q), payload{}, time.Duration(timeout)*time.Second+waitMargin)
	if failure, ok := err.(*apiError); ok && failure.code == "too_many_waits_for_caller" {
		return fmt.Errorf("%s\nEvery running 'nhub wait' (and every MCP wait) with this token holds one. Stop one or let it finish, then run 'nhub wait' again; one wait per item is enough.", failure)
	}
	if err != nil {
		return err
	}
	r := res.value
	if o.has("json") {
		c.printJSON(res.raw)
	} else {
		if r.TimedOut {
			c.note("No feedback within %d s\n", timeout)
		} else {
			c.printThreads(r.Feedback, id)
		}
		if n := r.OmittedThreads; n > 0 {
			c.note("%d more thread%s with feedback not in this answer (size limit); the next wait returns them\n", n, plural(n))
		}
	}
	if r.WaitCursor == "" {
		return fmt.Errorf("the hub at %s sent no wait_cursor, so there is no cursor for the next wait; it is older than release v7: update the hub", c.auth.URL)
	}
	if !o.has("json") {
		c.note("Next: nhub wait %s --since %s\n", id, r.WaitCursor)
	}
	return nil
}
