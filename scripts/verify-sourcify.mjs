// Publishes the source of the Sepolia deployment on Sourcify (API v2), from the exact compiler input hardhat-deploy
// saved in deployments/sepolia. Needs no API key.
//
// Usage: node scripts/verify-sourcify.mjs
//
// (`npx hardhat verify` in this project still calls Sourcify's removed v1 API, and Etherscan needs an API key.)
import { readFileSync } from "node:fs";

const API = "https://sourcify.dev/server";
const CHAIN_ID = 11155111;
const HEADERS = { "user-agent": "outguess-verify-script/1.0", "content-type": "application/json" };
const CONTRACTS = [
  ["Chip", "contracts/Chip.sol:Chip"],
  ["Outguess", "contracts/Outguess.sol:Outguess"],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;

for (const [name, contractIdentifier] of CONTRACTS) {
  const dep = JSON.parse(readFileSync(`deployments/sepolia/${name}.json`, "utf8"));
  const stdJsonInput = JSON.parse(readFileSync(`deployments/sepolia/solcInputs/${dep.solcInputHash}.json`, "utf8"));
  const compilerVersion = JSON.parse(dep.metadata).compiler.version;

  const res = await fetch(`${API}/v2/verify/${CHAIN_ID}/${dep.address}`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      stdJsonInput,
      compilerVersion,
      contractIdentifier,
      creationTransactionHash: dep.transactionHash,
    }),
  });
  const job = await res.json();
  if (res.status === 409) {
    console.log(`${name} ${dep.address}: already verified`);
    continue;
  }
  if (!job.verificationId) {
    console.log(`${name} ${dep.address}: request failed (${res.status}) ${JSON.stringify(job).slice(0, 300)}`);
    failed = true;
    continue;
  }

  let done = false;
  for (let i = 0; i < 60 && !done; i++) {
    await sleep(5000);
    const status = await (await fetch(`${API}/v2/verify/${job.verificationId}`, { headers: HEADERS })).json();
    if (!status.isJobCompleted) continue;
    done = true;
    if (status.contract?.match) {
      console.log(
        `${name} ${dep.address}: ${status.contract.match} (creation ${status.contract.creationMatch}, runtime ${status.contract.runtimeMatch})`,
      );
      console.log(`  https://repo.sourcify.dev/${CHAIN_ID}/${dep.address}`);
    } else if (status.error?.customCode === "already_verified") {
      console.log(`${name} ${dep.address}: already verified`);
      console.log(`  https://repo.sourcify.dev/${CHAIN_ID}/${dep.address}`);
    } else {
      console.log(`${name} ${dep.address}: not verified ${JSON.stringify(status.error ?? status).slice(0, 300)}`);
      failed = true;
    }
  }
  if (!done) {
    console.log(`${name} ${dep.address}: still pending after 5 minutes (job ${job.verificationId})`);
    failed = true;
  }
}

process.exit(failed ? 1 : 0);
