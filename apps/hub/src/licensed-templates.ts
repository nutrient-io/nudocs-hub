import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { NotFoundError } from "@artifact-hub/core";
import { z } from "zod";
import { HttpError } from "./errors.js";

const id = z
  .string()
  .max(128)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
const version = z
  .string()
  .max(64)
  .regex(/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const buyerId = z.string().regex(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const maxFileBytes = 2 * 1024 * 1024;
const file = z.strictObject({
  id,
  title: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^<>\p{Cc}\p{Cf}\p{Cs}]+$/u)
    .refine((s) => !!s.trim()),
  version,
  sha256: digest,
  html: z.string().min(1).max(maxFileBytes),
});
const selection = { orderId: id, offerId: id, version, licenseId: id, reviewDigest: digest };
const snapshot = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.literal("sandbox"),
  deliveries: z.array(
    z.strictObject({
      ...selection,
      buyerId,
      sellerId: id,
      status: z.literal("delivered"),
      files: z.array(file).min(1).max(8),
    }),
  ),
});

export const licensedBuyer = z.tuple([buyerId]);
export const licensedImport = z.strictObject({
  ...selection,
  as_user: buyerId,
  fileId: id,
  sha256: digest,
  confirmed: z.literal(true),
});

// Only the operator can establish buyer and license bindings. Read their
// atomically replaced snapshot on each operation, never from a browser-supplied
// path, order link, cached listing or free catalog.
async function currentDeliveries(path: string, userId: string) {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 32 * 1024 * 1024) throw new Error();
      const bytes = await handle.readFile();
      if (bytes.length !== info.size) throw new Error();
      const { deliveries } = snapshot.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      );
      const orders = new Set<string>();
      for (const order of deliveries) {
        if (orders.has(order.orderId)) throw new Error();
        orders.add(order.orderId);
        const files = new Set<string>();
        for (const item of order.files) {
          if (files.has(item.id)) throw new Error();
          files.add(item.id);
          const html = Buffer.from(item.html);
          if (
            html.byteLength > maxFileBytes ||
            html.toString() !== item.html ||
            createHash("sha256").update(html).digest("hex") !== item.sha256
          )
            throw new Error();
        }
      }
      return deliveries.filter((delivery) => delivery.buyerId === userId);
    } finally {
      await handle.close();
    }
  } catch {
    // Snapshot diagnostics may contain another buyer's data, paths or payload.
    throw new HttpError(503, "unavailable", "Licensed templates are unavailable. Contact the Hub operator.");
  }
}

export async function listLicensedTemplates(path: string, userId: string) {
  const orders = await currentDeliveries(path, userId);
  return orders.map(({ orderId, offerId, version, sellerId, licenseId, reviewDigest, status, files }) => ({
    orderId,
    offerId,
    version,
    sellerId,
    licenseId,
    reviewDigest,
    status,
    files: files.map(({ id, title, version, sha256 }) => ({ id, title, version, sha256 })),
  }));
}

export async function selectLicensedFile(
  path: string,
  userId: string,
  request: z.infer<typeof licensedImport>,
) {
  const orders = await currentDeliveries(path, userId);
  const order = orders.find((candidate) => candidate.orderId === request.orderId);
  if (!order) throw new NotFoundError();
  const selected = order.files.find((candidate) => candidate.id === request.fileId);
  if (
    order.offerId !== request.offerId ||
    order.version !== request.version ||
    order.licenseId !== request.licenseId ||
    order.reviewDigest !== request.reviewDigest ||
    !selected ||
    selected.sha256 !== request.sha256
  ) {
    throw new HttpError(
      409,
      "conflict",
      "The delivery changed. Refresh your licensed templates and choose again.",
    );
  }
  return { title: selected.title, bytes: Buffer.from(selected.html) };
}
