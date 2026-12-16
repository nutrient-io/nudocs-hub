# Optional document processing with Nutrient DWS

NuDocs Hub 0.1.1 includes interactive HTML review, local HTML-to-Markdown conversion, read-only PDF preview in the browser and original Office file downloads. None of these operations requires a Nutrient account.

Add [Nutrient Document Web Services (DWS)](https://www.nutrient.io/api/?utm_source=nudocs_hub&utm_medium=docs&utm_campaign=oss_launch&utm_content=setup_overview) for server-side conversions such as Markdown extraction, Office-to-PDF previews and cover images. These work in the OSS image without the Nutrient Web SDK.

## Before you enable DWS

**Setting `DWS_API_KEY` in the self-hosted stack enables server-side conversions by default.** Hub can send eligible files to Nutrient, including newly published HTML for cover images. The local demo requires both a key and `DWS_RENDITIONS=1`. Set `DWS_RENDITIONS=0` to disable conversions.

- The default `DWS_RENDITIONS_DATA_CLASSES=working` limits cloud conversions to `working` items. This includes generating PDF previews for Office guest links.
- Use `working,confidential` only if your policy permits sending confidential items to Nutrient. Hub always excludes `customer` items from DWS.
- Review your plan’s charges, permitted uses and data retention settings under the [DWS API terms](https://www.nutrient.io/legal/cloud-terms/) before enabling conversions.

See the [runtime defaults](../apps/hub/src/config.ts), [rendition routes](../apps/hub/src/renditions.ts) and [DWS build client](../packages/core/src/renditions/dws-build.ts).

## Configure a self-hosted Hub

1. Follow the [self-hosting guide](SELF-HOSTING.md). Obtain a [Nutrient Cloud API key](https://www.nutrient.io/api/?utm_source=nudocs_hub&utm_medium=docs&utm_campaign=oss_launch&utm_content=setup_key) with access to `/viewer/build`. Store it as `DWS_API_KEY` in deployment secrets or a protected `.env.selfhost` file.
2. Choose which files can be converted. This example enables conversions for working documents only.

```dotenv
NUDOCS_HUB_IMAGE=ghcr.io/nutrient-io/nudocs-hub-oss:0.1.1
DWS_RENDITIONS=1
DWS_RENDITIONS_DATA_CLASSES=working
```

3. Recreate the Hub with the new settings.

```sh
docker compose --env-file .env.selfhost -f docker-compose.selfhost.yml up -d --wait
```

## Verify with non-sensitive samples

Set `url` to a `working` DOCX item URL. Run `nhub get "$url" --markdown`, `nhub get "$url" --pdf -o preview.pdf` or `nhub get "$url" --cover -o cover.png`. HTML-to-Markdown alone does not exercise DWS.

## Viewer availability

This release provides native read-only PDF preview and downloads of original Office files. Collaborative PDF markup and in-browser Office viewing are planned for a separate Viewer edition under commercial terms. Adding an API key to the OSS image enables eligible conversions only.

The [Apache 2.0 license](../LICENSE) covers the Hub source. The default install, build and tests require no Nutrient Web SDK. Review the [service terms](https://www.nutrient.io/legal/cloud-terms/) before enabling cloud processing.
