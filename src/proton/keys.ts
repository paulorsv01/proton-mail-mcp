import {
  createMessage,
  decrypt,
  decryptKey,
  type PrivateKey,
  readMessage,
  readPrivateKey,
  readSignature,
  verify,
} from "openpgp";
import { call, type Tokens } from "./api";

// Key unlocking as proton-cli v5.6.0 does it (internal/account/keys/keys.go
// unlockKeyRing and decryptToken): user keys open with the key password; an
// address key with a token opens with the token decrypted by the user key and
// checked against its detached signature; a legacy address key opens with the
// key password itself. Inactive keys are skipped, and a key that will not
// open is left out while the others still work. Why each key was left out is
// kept, without any key material, so a failure can be explained.

type ApiKey = { ID: string; PrivateKey: string; Active: number; Primary: number; Token?: string | null; Signature?: string | null };

export type ApiUser = { ID: string; Name: string; Email: string; Keys: ApiKey[] };

export type ApiAddress = {
  ID: string;
  Email: string;
  DisplayName: string;
  Status: number;
  Send: number;
  Receive: number;
  Order: number;
  Keys: ApiKey[];
};

export type AddressRing = { address: ApiAddress; read: PrivateKey[]; write?: PrivateKey };

export type Skipped = { owner: string; key: string; reason: string };

export type Unlocked = { user: ApiUser; addresses: Map<string, AddressRing>; skipped: Skipped[] };

export async function getUser(tokens: Tokens): Promise<ApiUser> {
  return (await call<{ User: ApiUser }>(tokens, "GET", "/core/v4/users")).User;
}

export async function getAddresses(tokens: Tokens): Promise<ApiAddress[]> {
  return (await call<{ Addresses: ApiAddress[] }>(tokens, "GET", "/core/v4/addresses")).Addresses;
}

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 200);

async function openKey(armored: string, passphrase: string): Promise<PrivateKey | string> {
  let locked: PrivateKey;
  try {
    locked = await readPrivateKey({ armoredKey: armored });
  } catch (error) {
    return `não legível: ${reason(error)}`;
  }
  try {
    return await decryptKey({ privateKey: locked, passphrase });
  } catch (error) {
    return `não abriu: ${reason(error)}`;
  }
}

// gopenpgp's VerifyDetached runs with DisableVerifyTimeCheck; openpgp.js has no
// such switch, so a check that fails on time is repeated at the signature's
// own creation time.
async function tokenPassphrase(key: ApiKey, userKeys: PrivateKey[]): Promise<string> {
  const { data } = await decrypt({
    message: await readMessage({ armoredMessage: key.Token! }),
    decryptionKeys: userKeys,
    format: "binary",
  });
  const token = data as Uint8Array;
  const signature = await readSignature({ armoredSignature: key.Signature! });
  const check = async (date?: Date) => {
    const { signatures } = await verify({
      message: await createMessage({ binary: token }),
      signature,
      verificationKeys: userKeys.map((k) => k.toPublic()),
      expectSigned: true,
      format: "binary",
      date,
    });
    await signatures[0]?.verified;
  };
  try {
    await check();
  } catch {
    const created = signature.packets[0]?.created ?? undefined;
    if (!created) throw new Error("assinatura do token sem data");
    await check(created);
  }
  return new TextDecoder().decode(token);
}

export async function unlock(user: ApiUser, addresses: ApiAddress[], keyPassword: string): Promise<Unlocked> {
  const skipped: Skipped[] = [];
  const userKeys: PrivateKey[] = [];
  for (const k of user.Keys) {
    if (k.Active === 0) continue;
    const opened = await openKey(k.PrivateKey, keyPassword);
    if (typeof opened === "string") skipped.push({ owner: "user", key: k.ID, reason: opened });
    else userKeys.push(opened);
  }
  if (userKeys.length === 0) {
    throw new Error(`Nenhuma chave de usuário abriu (${skipped.map((s) => s.reason).join("; ")}).`);
  }

  const rings = new Map<string, AddressRing>();
  for (const address of addresses) {
    const ring: AddressRing = { address, read: [] };
    for (const k of address.Keys) {
      if (k.Active === 0) continue;
      let secret = keyPassword;
      if (k.Token && k.Signature) {
        try {
          secret = await tokenPassphrase(k, userKeys);
        } catch (error) {
          skipped.push({ owner: address.Email, key: k.ID, reason: `token: ${reason(error)}` });
          continue;
        }
      }
      const opened = await openKey(k.PrivateKey, secret);
      if (typeof opened === "string") {
        skipped.push({ owner: address.Email, key: k.ID, reason: opened });
        continue;
      }
      ring.read.push(opened);
      if (k.Primary === 1) ring.write = opened;
    }
    rings.set(address.ID, ring);
  }
  return { user, addresses: rings, skipped };
}
