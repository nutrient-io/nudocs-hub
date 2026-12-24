package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/textproto"
	"os"
	"os/exec"
	"strings"
	"time"
)

// Never relay gh diagnostics, account details, headers, or email lists.
// A failed command is not evidence of absence. Only a structured GitHub
// response with the expected gh exit status can contribute a negative check.
func githubGet(ctx context.Context, path string, dst any) int {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", "api", "--hostname", "github.com", "--method", "GET", "--include", "-H", "X-GitHub-Api-Version: 2026-03-10", path)
	cmd.WaitDelay = 2 * time.Second
	cmd.Env = []string{"GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "NO_COLOR=1"}
	for _, key := range []string{"PATH", "HOME", "TMPDIR", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "GH_TOKEN", "GITHUB_TOKEN", "HTTPS_PROXY", "NO_PROXY"} {
		if v, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+v)
		}
	}
	raw, err := cmd.Output()
	defer clear(raw)
	if ctx.Err() != nil || len(raw) > 1<<20 {
		return 0
	}
	r := bufio.NewReader(bytes.NewReader(raw))
	http := textproto.NewReader(r)
	status, e := http.ReadLine()
	parts := strings.Fields(status)
	if e != nil || len(parts) < 2 || !strings.HasPrefix(parts[0], "HTTP/") {
		return 0
	}
	headers, e := http.ReadMIMEHeader()
	if e != nil || headers.Get("X-GitHub-Request-Id") == "" {
		return 0
	}
	dec := json.NewDecoder(r)
	if err == nil && parts[1] == "200" && dec.Decode(dst) == nil && dec.Decode(new(any)) == io.EOF {
		return 200
	}
	var exit *exec.ExitError
	var missing struct{ Message string }
	if errors.As(err, &exit) && exit.ExitCode() == 1 && parts[1] == "404" && dec.Decode(&missing) == nil && missing.Message == "Not Found" && dec.Decode(new(any)) == io.EOF {
		return 404
	}
	return 0
}

type githubAccount struct {
	ID   int64
	Type string
}

func githubUser(ctx context.Context) (int64, error) {
	var user githubAccount
	if githubGet(ctx, "user", &user) != 200 || user.ID <= 0 || user.Type != "User" {
		return 0, errors.New("sign in to github.com with gh as the personal GitHub App owner and check connectivity")
	}
	return user.ID, nil
}

func githubOwner(ctx context.Context, admin string) (int64, error) {
	owner, err := githubUser(ctx)
	if err != nil {
		return 0, err
	}
	var addresses []struct {
		Email             string
		Primary, Verified bool
	}
	if githubGet(ctx, "user/emails?per_page=100", &addresses) != 200 {
		return 0, errors.New("cannot read GitHub email verification. Check gh authentication and user:email access on github.com")
	}
	found := false
	for _, address := range addresses {
		if address.Primary {
			if found || !address.Verified || address.Email == "" || admin != "" && !strings.EqualFold(address.Email, admin) {
				return 0, errors.New("use the verified primary GitHub email of the active gh account for --admin and the same account in the browser")
			}
			found = true
		}
	}
	if !found {
		return 0, errors.New("no verified primary GitHub email found. Check the active gh account and GitHub email settings")
	}
	return owner, nil
}
