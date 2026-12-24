package main

import (
	"archive/zip"
	"bytes"
	"errors"
	"os"
	"sync"
)

// Only the archive linked at build time may provide executable deployment
// helpers. The binary's installation directory can contain unrelated files.
var cloudAssets struct {
	sync.Mutex
	root string
}

func cloudRuntimeRoot() (string, error) {
	cloudAssets.Lock()
	defer cloudAssets.Unlock()
	if cloudAssets.root != "" {
		return cloudAssets.root, nil
	}
	if len(cloudArchive) == 0 {
		return "", errors.New("this build has no managed cloud runtimes. Use the official release or run bash build-cloud-assets.sh and go build -tags cloudassets . in packages/cli")
	}
	bundle, err := zip.NewReader(bytes.NewReader(cloudArchive), int64(len(cloudArchive)))
	if err != nil {
		return "", errors.New("invalid embedded cloud runtime archive")
	}
	dir, err := os.MkdirTemp("", "nhub-cloud-*")
	if err != nil {
		return "", errors.New("cannot create a private temporary cloud runtime directory")
	}
	if err = os.CopyFS(dir, bundle); err != nil {
		_ = os.RemoveAll(dir)
		return "", errors.New("could not unpack the embedded cloud runtimes")
	}
	cloudAssets.root = dir
	return dir, nil
}

func cleanupCloudRuntime() {
	cloudAssets.Lock()
	defer cloudAssets.Unlock()
	if cloudAssets.root != "" {
		_ = os.RemoveAll(cloudAssets.root)
		cloudAssets.root = ""
	}
}
