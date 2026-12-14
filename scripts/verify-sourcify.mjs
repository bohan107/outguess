// Publishes the source of the Sepolia deployment on Sourcify (API v2), from the exact compiler input hardhat-deploy
// saved in deployments/sepolia. Needs no API key.
//
// Usage: npm run verify:sepolia   (or: node scripts/verify-sourcify.mjs)
//
// (`npx hardhat verify` in this project only covers Etherscan, which needs an API key: hardhat-verify 2.1 still
// calls Sourcify's removed v1 API.)
import { readFileSync } from "node:fs";

const API = "https://sourcify.dev/server";
const CHAIN_ID = 11155111;
const HEADERS = { "user-agent": "outguess-verify-script/1.0", "content-type": "application/json" };
const CONTRACTS = [
  ["Chip", "contracts/Chip.sol:Chip"],
  ["Outguess", "contracts/Outguess.sol:Outguess"],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const link = (address) => `  https://repo.sourcify.dev/${CHAIN_ID}/${address}`;

/** fetch + JSON body, tolerating a non-JSON error page (a gateway 502, say). */
async function request(url, init) {
  const res = await fetch(url, { ...init, headers: HEADERS });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = { message: text.slice(0, 200) };
  }
  return { status: res.status, body };
}

/** Returns true when the contract ends up verified (now or before). */
async function verify(name, contractIdentifier) {
  const dep = JSON.parse(readFileSync(`deployments/sepolia/${name}.json`, "utf8"));
  const stdJsonInput = JSON.parse(readFileSync(`deployments/sepolia/solcInputs/${dep.solcInputHash}.json`, "utf8"));
  const compilerVersion = JSON.parse(dep.metadata).compiler.version;
  const label = `${name} ${dep.address}`;

  const { status, body } = await request(`${API}/v2/verify/${CHAIN_ID}/${dep.address}`, {
    method: "POST",
    body: JSON.stringify({
      stdJsonInput,
      compilerVersion,
      contractIdentifier,
      creationTransactionHash: dep.transactionHash,
    }),
  });
  if (status === 409 || body.customCode === "already_verified") {
    console.log(`${label}: already verified\n${link(dep.address)}`);
    return true;
  }
  if (status === 429 && body.customCode === "duplicate_verification_request") {
    console.log(`${label}: a verification is already running for it, run this again in a minute`);
    return false;
  }
  if (!body.verificationId) {
    console.log(`${label}: request failed (${status}) ${JSON.stringify(body).slice(0, 300)}`);
    return false;
  }

  for (let i = 0; i < 60; i++) {
    await sleep(5000);
    let job;
    try {
      job = await request(`${API}/v2/verify/${body.verificationId}`);
    } catch (e) {
      console.log(`${label}: could not read the job (${e.message}), retrying…`);
      continue;
    }
    if (job.status === 404) {
      console.log(`${label}: Sourcify lost job ${body.verificationId}, run this again`);
      return false;
    }
    if (!job.body.isJobCompleted) continue;
    const c = job.body.contract;
    if (c?.match) {
      console.log(
        `${label}: ${c.match} (creation ${c.creationMatch}, runtime ${c.runtimeMatch})\n${link(dep.address)}`,
      );
      return true;
    }
    if (job.body.error?.customCode === "already_verified") {
      console.log(`${label}: already verified\n${link(dep.address)}`);
      return true;
    }
    console.log(`${label}: not verified ${JSON.stringify(job.body.error ?? job.body).slice(0, 300)}`);
    return false;
  }
  console.log(`${label}: still pending after 5 minutes (job ${body.verificationId})`);
  return false;
}

let failed = false;
for (const [name, id] of CONTRACTS) {
  try {
    if (!(await verify(name, id))) failed = true;
  } catch (e) {
    console.log(`${name}: ${e.message}`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
