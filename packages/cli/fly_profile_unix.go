//go:build unix

package main

import (
	"os"
	"syscall"
)

func flyProfilePrivate(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == os.Geteuid() && info.Mode().Perm()&0077 == 0
}
