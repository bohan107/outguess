// Copies the compiled ABIs into the frontend so the UI always matches the contracts.
import { readFileSync, writeFileSync } from "node:fs";
for (const name of ["Outguess", "Chip"]) {
  const { abi } = JSON.parse(readFileSync(`artifacts/contracts/${name}.sol/${name}.json`, "utf8"));
  writeFileSync(`frontend/src/abi/${name}.json`, JSON.stringify(abi, null, 2) + "\n");
  console.log(`exported ${name} ABI (${abi.length} entries)`);
}
