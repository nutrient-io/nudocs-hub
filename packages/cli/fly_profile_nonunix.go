//go:build !unix

package main

import "os"

// This beta does not edit local profiles on hosts where owner-only access
// cannot be verified. Existing explicit --app/--org calls remain available.
func flyProfilePrivate(os.FileInfo) bool { return false }
