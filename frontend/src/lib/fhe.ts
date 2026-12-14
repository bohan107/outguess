import {
  ChainMismatchError,
  ConfigurationError,
  NotEntitledError,
  RpcRateLimitError,
  SignerRequiredError,
  SigningFailedError,
  SigningRejectedError,
  ZamaSDK,
} from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/ethers";
import { web } from "@zama-fhe/sdk/web";
import { sepolia } from "@zama-fhe/sdk/chains";
import { CHIP_ADDRESS, GAME_ADDRESS } from "./config";
import { ensureSepolia } from "./chain";

type Hex = `0x${string}`;

let sdk: ZamaSDK | null = null;

/** Lazily create the Zama SDK bound to the injected wallet (needs window.ethereum). */
export function getSdk(): ZamaSDK {
  if (sdk) return sdk;
  const ethereum = (window as unknown as { ethereum?: unknown }).ethereum;
  if (!ethereum) throw new Error("No wallet found. Install MetaMask or another browser wallet.");
  sdk = new ZamaSDK(
    createConfig({
      chains: [sepolia],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ethereum: ethereum as any,
      relayers: { [sepolia.id]: web({ timeout: 5 * 60_000 }) },
      telemetry: "off",
    }),
  );
  return sdk;
}

/** Encrypt one uint8 move in the browser, bound to the game contract and the player. */
export async function encryptMove(value: number, player: string) {
  // The SDK follows the wallet's network and only knows Sepolia.
  await ensureSepolia();
  const res = await getSdk().encrypt({
    values: [{ type: "euint8", value: BigInt(value) }],
    contractAddress: GAME_ADDRESS,
    userAddress: player as Hex,
  });
  return { handle: res.encryptedValues[0] as Hex, inputProof: res.inputProof };
}

/** One signature lets this browser decrypt the player's own values on both contracts (cached ~30 days). */
export async function ensurePermit() {
  const s = getSdk();
  const contracts = [GAME_ADDRESS, CHIP_ADDRESS];
  if (!(await s.permits.hasPermit(contracts))) await s.permits.grantPermit(contracts);
}

const ZERO = "0x0000000000000000000000000000000000000000000000000000000000000000";

/**
 * User-decrypt handles the connected player has ACL rights on.
 * `budget` bounds the wait (attempts and total time) for checks that should fall through quickly when the
 * relayer is slow; the permit signature itself is never timed out.
 */
export async function decryptMine(
  items: { handle: string; contract: string }[],
  budget?: { attempts: number; delayMs: number; timeoutMs: number },
) {
  const wanted = items.filter((i) => i.handle && i.handle !== ZERO);
  if (wanted.length === 0) return {} as Record<string, bigint | boolean>;
  await ensureSepolia();
  await ensurePermit();
  const run = retry(
    () =>
      getSdk().decryption.decryptValues(
        wanted.map((i) => ({ encryptedValue: i.handle as Hex, contractAddress: i.contract as Hex })),
      ),
    budget?.attempts,
    budget?.delayMs,
  );
  const out = budget
    ? await Promise.race([
        run,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Decryption timed out")), budget.timeoutMs),
        ),
      ])
    : await run;
  const result: Record<string, bigint | boolean> = {};
  for (const [k, v] of Object.entries(out)) result[k.toLowerCase()] = v as bigint | boolean;
  return result;
}

/**
 * Public decryption of a round's aggregate, with the KMS proof the contract verifies onchain.
 * Right after a close the ciphertexts need a while, hence many attempts; a later check can ask for fewer.
 */
export async function decryptAggregate(handles: string[], attempts = 45) {
  await ensureSepolia();
  return retry(() => getSdk().decryption.decryptPublicValues(handles as Hex[]), attempts, 4000);
}

/**
 * One public decryption attempt, no retry (used to show that a pick is not public).
 * Only the decryption call: run ensureSepolia() first, so a wallet problem is never mistaken for a refusal.
 */
export async function publicDecryptOnce(handle: string) {
  return getSdk().decryption.decryptPublicValues([handle as Hex]);
}

/**
 * One user decryption attempt with the connected player's own permit, no retry (used to show an ACL refusal).
 * Only the decryption call: run ensureSepolia() and ensurePermit() first, so a declined or failed signature is never
 * mistaken for a refusal.
 */
export async function userDecryptOnce(handle: string, contract: string) {
  return getSdk().decryption.decryptValues([{ encryptedValue: handle as Hex, contractAddress: contract as Hex }]);
}

type ErrLike = { name?: string; code?: unknown; statusCode?: number; message?: string; cause?: unknown };

/** The error and the errors it wraps: the SDK wraps the ACL error in DecryptionFailedError (as its `cause`). */
function causes(e: unknown): ErrLike[] {
  const out: ErrLike[] = [];
  let cur = e;
  for (let depth = 0; depth < 6 && cur && typeof cur === "object" && !out.includes(cur as ErrLike); depth++) {
    out.push(cur as ErrLike);
    cur = (cur as ErrLike).cause;
  }
  return out;
}

/** Messages of the ACL checks in the SDK, e.g. "Handle 0x… is not allowed for public decryption". */
const ACL_REFUSAL =
  /not (authorized|allowed) (to|for) (user|public) decrypt|is not authorized to decrypt handle|not entitled to decrypt/i;

/**
 * A real ACL refusal from a decryption call: the SDK reads the ACL onchain and refuses in the browser before it
 * contacts the relayer (the KMS enforces the same rule). NotEntitledError (user decryption) or the SDK's
 * AclPublicDecryptionError / AclUserDecryptionError, also when wrapped in another error.
 */
export function isAclRefusal(e: unknown) {
  return causes(e).some(
    (err) =>
      err instanceof NotEntitledError ||
      err.name === "NotEntitledError" ||
      err.code === "NOT_ENTITLED" ||
      err.name === "AclPublicDecryptionError" ||
      err.name === "AclUserDecryptionError" ||
      ACL_REFUSAL.test(String(err.message ?? "")),
  );
}

/** The wallet could not produce the signature (not a refusal by the player), so nothing was asked. */
export function isSigningFailed(e: unknown) {
  const err = e as ErrLike;
  return e instanceof SigningFailedError || err?.name === "SigningFailedError" || err?.code === "SIGNING_FAILED";
}

/** The player declined the wallet signature (permit), so nothing was asked. */
export function isDeclined(e: unknown) {
  const err = e as ErrLike;
  return (
    e instanceof SigningRejectedError ||
    err?.code === "ACTION_REJECTED" ||
    err?.code === 4001 ||
    /user rejected|user denied/i.test(String(err?.message ?? ""))
  );
}

/** Network trouble (relayer down, timeout, rate limit), which says nothing about who may decrypt. */
export function isUnreachable(e: unknown) {
  // The SDK wraps network failures (e.g. DecryptionFailedError with a TypeError cause), so look down the chain.
  return causes(e).some((err) => {
    if (err instanceof RpcRateLimitError || err?.code === "RPC_RATE_LIMITED") return true;
    if (err instanceof TypeError) return true; // fetch() failures
    if (
      err?.name === "RelayerRequestFailedError" &&
      (err.statusCode === undefined || err.statusCode === 429 || err.statusCode >= 500)
    )
      return true;
    return /timeout|timed out|failed to fetch|fetch failed|network|econn|socket|unavailable|\b50[234]\b/i.test(
      `${err?.name ?? ""} ${err?.message ?? ""}`,
    );
  });
}

/** The coprocessor needs a few seconds after a tx before ciphertexts can be decrypted. */
async function retry<T>(fn: () => Promise<T>, attempts = 30, delayMs = 4000): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      // Permanent failures surface at once; only transient ones (ciphertext not ready yet) are retried.
      if (
        e instanceof ConfigurationError ||
        e instanceof ChainMismatchError ||
        e instanceof SigningRejectedError ||
        e instanceof SignerRequiredError
      )
        throw e;
      const msg = String((e as Error)?.message ?? e).toLowerCase();
      if (msg.includes("reject") || msg.includes("denied")) throw e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw last;
}
