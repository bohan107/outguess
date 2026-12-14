import { ZeroAddress } from "ethers";
import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy, execute, fetchIfDifferent, read } = hre.deployments;

  const chip = await deploy("Chip", { from: deployer, args: [deployer], log: true });

  // The cCHIP minter can be set only once. If an existing cCHIP already mints for a game and the game would be
  // deployed again, the new game could never mint bot stakes, so stop before deploying it.
  const minter: string = await read("Chip", "minter");
  const gameArgs = [chip.address, deployer];
  const { differences } = await fetchIfDifferent("Outguess", { from: deployer, args: gameArgs });
  if (differences && minter !== ZeroAddress) {
    throw new Error(
      `cCHIP ${chip.address} already mints for ${minter}, so a new Outguess could never mint. ` +
        `Deploy both again with: npx hardhat deploy --network ${hre.network.name} --reset`,
    );
  }

  const game = await deploy("Outguess", { from: deployer, args: gameArgs, log: true });

  if (minter !== game.address) {
    await execute("Chip", { from: deployer, log: true }, "setMinter", game.address);
  }

  console.log(`Chip (cCHIP): ${chip.address}`);
  console.log(`Outguess:     ${game.address}`);
};
export default func;
func.id = "deploy_outguess";
func.tags = ["Outguess"];
