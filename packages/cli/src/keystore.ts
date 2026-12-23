import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { concat, hexToBytes, keccak256, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { z } from "zod";
import { CliError } from "./format.js";

const hexText = z.string().regex(/^[0-9a-fA-F]+$/);
/** Web3 Secret Storage v3, the format common wallets and `cast wallet` read. */
const fileSchema = z.object({
  version: z.literal(3),
  address: z.string().optional(),
  crypto: z.object({
    cipher: z.literal("aes-128-ctr"),
    cipherparams: z.object({ iv: hexText.length(32) }),
    ciphertext: hexText.length(64),
    kdf: z.literal("scrypt"),
    kdfparams: z.object({ dklen: z.literal(32), n: z.number().int().min(2).max(1 << 20), r: z.number().int().min(1).max(32), p: z.number().int().min(1).max(16), salt: hexText }),
    mac: hexText.length(64),
  }),
});
type Kdf = { n: number; r: number; p: number };
const STRONG: Kdf = { n: 1 << 17, r: 8, p: 1 };

const derive = (password: string, salt: Uint8Array, k: Kdf): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scrypt(password.normalize("NFKC"), salt, 32, { N: k.n, r: k.r, p: k.p, maxmem: 128 * k.r * (k.n + k.p + 32) + (1 << 20) }, (e, key) => (e ? reject(e) : resolve(key))));
const macOf = (key: Buffer, ciphertext: Uint8Array) => hexToBytes(keccak256(concat([key.subarray(16, 32), ciphertext])));

/** Creates a new key and writes it encrypted. Never replaces an existing file. */
export async function createKeystore(file: string, password: string, kdf: Kdf = STRONG): Promise<string> {
  if (password.length < 8) throw new CliError("The password needs at least 8 characters");
  const secret = generatePrivateKey();
  const { address } = privateKeyToAccount(secret);
  const salt = randomBytes(32), iv = randomBytes(16);
  const key = await derive(password, salt, kdf);
  const cipher = createCipheriv("aes-128-ctr", key.subarray(0, 16), iv);
  const ciphertext = Buffer.concat([cipher.update(hexToBytes(secret)), cipher.final()]);
  const text = JSON.stringify({
    version: 3, id: randomUUID(), address: address.slice(2).toLowerCase(),
    crypto: {
      cipher: "aes-128-ctr", cipherparams: { iv: iv.toString("hex") }, ciphertext: ciphertext.toString("hex"), kdf: "scrypt",
      kdfparams: { dklen: 32, ...kdf, salt: salt.toString("hex") }, mac: Buffer.from(macOf(key, ciphertext)).toString("hex"),
    },
  }, null, 2);
  await mkdir(path.dirname(path.resolve(file)), { recursive: true, mode: 0o700 });
  let handle;
  try {
    handle = await open(file, "wx", 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new CliError(`${file} already exists. Nothing was written; choose another --out`);
    throw e;
  }
  try {
    await handle.chmod(0o600);
    await handle.writeFile(`${text}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  return address;
}
export async function openKeystore(file: string, password: string): Promise<PrivateKeyAccount> {
  const parsed = fileSchema.safeParse(await readJson(file));
  if (!parsed.success) throw new CliError(`${file} is not a scrypt keystore file (version 3)`);
  const c = parsed.data.crypto;
  const key = await derive(password, Buffer.from(c.kdfparams.salt, "hex"), c.kdfparams);
  const ciphertext = Buffer.from(c.ciphertext, "hex");
  if (!timingSafeEqual(macOf(key, ciphertext), Buffer.from(c.mac, "hex"))) throw new CliError("Wrong password for this keystore");
  const d = createDecipheriv("aes-128-ctr", key.subarray(0, 16), Buffer.from(c.cipherparams.iv, "hex"));
  return privateKeyToAccount(toHex(Buffer.concat([d.update(ciphertext), d.final()])));
}
async function readJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new CliError(`There is no keystore at ${file}. Create one with: keys generate --out ${file}`);
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
/** True when other users of this machine can read the file. */
export const isExposed = async (file: string): Promise<boolean> => process.platform !== "win32" && ((await stat(file)).mode & 0o077) !== 0;
