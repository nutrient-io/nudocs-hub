//go:build !cloudassets

package main

// Unit tests and local-only CLI builds require no Node toolchain.
var cloudArchive []byte
