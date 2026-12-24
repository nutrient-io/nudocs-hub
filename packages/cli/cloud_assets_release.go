//go:build cloudassets

package main

import _ "embed"

//go:embed cloudassets/runtime.zip
var cloudArchive []byte
