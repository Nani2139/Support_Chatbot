import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export async function writeUpload(root: string, storageKey: string, bytes: Buffer): Promise<void> {
  const full = resolveUpload(root, storageKey);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, bytes);
}

export async function readUpload(root: string, storageKey: string): Promise<Buffer> {
  return readFile(resolveUpload(root, storageKey));
}

export async function removeUpload(root: string, storageKey: string): Promise<void> {
  await rm(resolveUpload(root, storageKey), { force: true });
}

function resolveUpload(root: string, storageKey: string): string {
  if (storageKey.length === 0 || storageKey.includes("..") || path.isAbsolute(storageKey)) {
    throw new Error("Invalid storage key");
  }
  const rootPath = path.resolve(root);
  const full = path.resolve(rootPath, storageKey);
  if (full !== rootPath && !full.startsWith(rootPath + path.sep)) {
    throw new Error("Invalid storage key");
  }
  return full;
}
